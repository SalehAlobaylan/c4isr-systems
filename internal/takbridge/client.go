package takbridge

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
)

var (
	ErrBridgeDisabled = errors.New("takbridge: bridge is disabled by default (set Enabled=true to opt in)")
	ErrTLSRequired    = errors.New("takbridge: TLS certificates or loopback test mode required")
	ErrRateLimited    = errors.New("takbridge: outbound CoT rate limit exceeded")
)

type Config struct {
	Enabled              bool
	Address              string
	Partition            access.Partition
	TLSCertFile          string
	TLSKeyFile           string
	TLSCAFile            string
	InsecureLoopbackTest bool
	MaxEventsPerSec      float64
	DialTimeout          time.Duration
	ReadTimeout          time.Duration
	WriteTimeout         time.Duration
}

type tokenBucket struct {
	mu     sync.Mutex
	rate   float64
	burst  float64
	tokens float64
	last   time.Time
}

func newTokenBucket(rate float64) *tokenBucket {
	if rate <= 0 {
		rate = 20
	}
	burst := rate * 2
	if burst < 1 {
		burst = 1
	}
	return &tokenBucket{
		rate:   rate,
		burst:  burst,
		tokens: burst,
		last:   time.Now(),
	}
}

func (b *tokenBucket) Allow(now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if now.After(b.last) {
		elapsed := now.Sub(b.last).Seconds()
		b.tokens += elapsed * b.rate
		if b.tokens > b.burst {
			b.tokens = b.burst
		}
		b.last = now
	}
	if b.tokens < 1 {
		return false
	}
	b.tokens -= 1
	return true
}

type budgetReader struct {
	r         io.Reader
	remaining int64
}

func (b *budgetReader) Read(p []byte) (int, error) {
	if b.remaining <= 0 {
		return 0, ErrPayloadTooLarge
	}
	if int64(len(p)) > b.remaining {
		p = p[:b.remaining]
	}
	n, err := b.r.Read(p)
	b.remaining -= int64(n)
	return n, err
}

type Client struct {
	cfg     Config
	conn    net.Conn
	reader  *bufio.Reader
	budget  *budgetReader
	dec     *xml.Decoder
	limiter *tokenBucket
	writeMu sync.Mutex
}

func isLoopbackAddr(addr string) bool {
	host, _, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return false
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func deadlineWithContext(ctx context.Context, timeout time.Duration) time.Time {
	d := time.Now().Add(timeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(d) {
		return ctxDeadline
	}
	return d
}

func buildTLSConfig(cfg Config) (*tls.Config, error) {
	hasPair := cfg.TLSCertFile != "" || cfg.TLSKeyFile != ""
	if !hasPair && cfg.TLSCAFile == "" {
		return nil, fmt.Errorf("%w: no TLS cert/CA configured", ErrTLSRequired)
	}
	tlsCfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
	}
	if cfg.TLSCertFile != "" || cfg.TLSKeyFile != "" {
		if cfg.TLSCertFile == "" || cfg.TLSKeyFile == "" {
			return nil, fmt.Errorf("%w: both TLSCertFile and TLSKeyFile are required", ErrTLSRequired)
		}
		cert, err := tls.LoadX509KeyPair(cfg.TLSCertFile, cfg.TLSKeyFile)
		if err != nil {
			return nil, fmt.Errorf("takbridge: load client keypair: %w", err)
		}
		tlsCfg.Certificates = []tls.Certificate{cert}
	}
	if cfg.TLSCAFile != "" {
		caPEM, err := os.ReadFile(cfg.TLSCAFile)
		if err != nil {
			return nil, fmt.Errorf("takbridge: read CA file: %w", err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(caPEM) {
			return nil, fmt.Errorf("takbridge: invalid CA PEM bundle")
		}
		tlsCfg.RootCAs = pool
	}
	return tlsCfg, nil
}

func Dial(ctx context.Context, cfg Config) (*Client, error) {
	if !cfg.Enabled {
		return nil, ErrBridgeDisabled
	}
	if cfg.Partition == "" {
		cfg.Partition = access.ExerciseObservation
	}
	if err := ValidateBridgePartition(cfg.Partition); err != nil {
		return nil, err
	}
	if strings.TrimSpace(cfg.Address) == "" {
		return nil, errors.New("takbridge: Address is required")
	}
	if cfg.DialTimeout <= 0 {
		cfg.DialTimeout = 5 * time.Second
	}
	if cfg.ReadTimeout <= 0 {
		cfg.ReadTimeout = 10 * time.Second
	}
	if cfg.WriteTimeout <= 0 {
		cfg.WriteTimeout = 5 * time.Second
	}

	dialer := &net.Dialer{Timeout: cfg.DialTimeout}
	var conn net.Conn
	var err error

	if cfg.InsecureLoopbackTest {
		if !isLoopbackAddr(cfg.Address) {
			return nil, fmt.Errorf("%w: InsecureLoopbackTest cannot be used with non-loopback address %q", ErrTLSRequired, cfg.Address)
		}
		conn, err = dialer.DialContext(ctx, "tcp", cfg.Address)
	} else {
		tlsCfg, tlsErr := buildTLSConfig(cfg)
		if tlsErr != nil {
			return nil, tlsErr
		}
		tlsDialer := &tls.Dialer{NetDialer: dialer, Config: tlsCfg}
		conn, err = tlsDialer.DialContext(ctx, "tcp", cfg.Address)
	}
	if err != nil {
		return nil, fmt.Errorf("takbridge: dial %s: %w", cfg.Address, err)
	}

	br := bufio.NewReaderSize(conn, MaxCoTBytes+1024)
	budget := &budgetReader{r: br, remaining: MaxCoTBytes + 4096}
	dec := xml.NewDecoder(budget)
	dec.Strict = true
	dec.Entity = map[string]string{}

	return &Client{
		cfg:     cfg,
		conn:    conn,
		reader:  br,
		budget:  budget,
		dec:     dec,
		limiter: newTokenBucket(cfg.MaxEventsPerSec),
	}, nil
}

func (c *Client) SendEvent(ctx context.Context, ev Event) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if ev.Access != "" {
		wirePart := access.Partition(strings.TrimSpace(ev.Access))
		if err := ValidateBridgePartition(wirePart); err != nil {
			return err
		}
		if wirePart != c.cfg.Partition {
			return fmt.Errorf("%w: event partition %q does not match client partition %q", ErrForbiddenPartition, wirePart, c.cfg.Partition)
		}
	} else {
		ev.Access = string(c.cfg.Partition)
	}
	raw, err := MarshalCoT(ev)
	if err != nil {
		return err
	}
	if !c.limiter.Allow(time.Now()) {
		return ErrRateLimited
	}
	line := append(raw, '\n')

	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	stopCancel := context.AfterFunc(ctx, func() { _ = c.conn.SetWriteDeadline(time.Now()) })
	defer stopCancel()
	_ = c.conn.SetWriteDeadline(deadlineWithContext(ctx, c.cfg.WriteTimeout))
	_, err = c.conn.Write(line)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

// ReadEvent parses the next bounded <event>...</event> or self-closing <event .../> frame up to MaxCoTBytes (64 KiB).
func (c *Client) ReadEvent(ctx context.Context) (Event, error) {
	if err := ctx.Err(); err != nil {
		return Event{}, err
	}
	stopCancel := context.AfterFunc(ctx, func() { _ = c.conn.SetReadDeadline(time.Now()) })
	defer stopCancel()
	_ = c.conn.SetReadDeadline(deadlineWithContext(ctx, c.cfg.ReadTimeout))

	c.budget.remaining = MaxCoTBytes + 4096
	var start *xml.StartElement
	var startOffset int64
	for start == nil {
		beforeTok := c.dec.InputOffset()
		tok, err := c.dec.Token()
		if err != nil {
			if ctx.Err() != nil {
				return Event{}, ctx.Err()
			}
			if errors.Is(err, ErrPayloadTooLarge) {
				_ = c.conn.Close()
				return Event{}, ErrPayloadTooLarge
			}
			var netErr net.Error
			if !errors.As(err, &netErr) || !netErr.Timeout() {
				_ = c.conn.Close()
			}
			return Event{}, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			cp := t.Copy()
			start = &cp
			startOffset = beforeTok
		case xml.CharData:
			if len(bytes.TrimSpace(t)) > 0 {
				_ = c.conn.Close()
				return Event{}, fmt.Errorf("%w: unexpected top-level text", ErrInvalidCoT)
			}
			c.budget.remaining = MaxCoTBytes + 4096
		case xml.Comment, xml.ProcInst:
			continue
		case xml.Directive:
			_ = c.conn.Close()
			return Event{}, fmt.Errorf("%w: XML directives are disallowed", ErrInvalidCoT)
		}
	}
	if start.Name.Local != "event" {
		_ = c.conn.Close()
		return Event{}, fmt.Errorf("%w: expected <event>, got <%s>", ErrInvalidCoT, start.Name.Local)
	}

	var ev Event
	if err := c.dec.DecodeElement(&ev, start); err != nil {
		if ctx.Err() != nil {
			return Event{}, ctx.Err()
		}
		_ = c.conn.Close()
		if errors.Is(err, ErrPayloadTooLarge) {
			return Event{}, ErrPayloadTooLarge
		}
		return Event{}, fmt.Errorf("%w: xml decode failed: %v", ErrInvalidCoT, err)
	}
	if c.dec.InputOffset()-startOffset > MaxCoTBytes {
		_ = c.conn.Close()
		return Event{}, ErrPayloadTooLarge
	}
	if err := ValidateCoT(ev); err != nil {
		return Event{}, err
	}
	if rawAccess := strings.TrimSpace(ev.Access); rawAccess != "" {
		wirePart := access.Partition(rawAccess)
		if err := ValidateBridgePartition(wirePart); err != nil {
			return Event{}, err
		}
		if wirePart != c.cfg.Partition {
			return Event{}, fmt.Errorf("%w: inbound partition %q does not match bridge partition %q", ErrForbiddenPartition, wirePart, c.cfg.Partition)
		}
	}
	return ev, nil
}

func (c *Client) Close() error {
	if c.conn == nil {
		return nil
	}
	return c.conn.Close()
}
