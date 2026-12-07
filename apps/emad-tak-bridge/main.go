package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/takbridge"
)

type bridgeConfig struct {
	tokenFile string
	ingestURL string
	partition access.Partition
	takAddr   string
	tlsCert   string
	tlsKey    string
	tlsCA     string
	enabled   bool
	once      bool
}

func run(ctx context.Context, cfg bridgeConfig, logger *slog.Logger) error {
	if err := takbridge.ValidateBridgePartition(cfg.partition); err != nil {
		logger.Error("tak bridge rejected partition", "partition", cfg.partition, "error", err)
		return err
	}

	var bearerToken string
	if cfg.tokenFile != "" {
		rawTok, err := os.ReadFile(cfg.tokenFile)
		if err != nil {
			logger.Error("unable to read token-file", "path", cfg.tokenFile, "error", err)
			return err
		}
		bearerToken = strings.TrimSpace(string(rawTok))
		if bearerToken == "" {
			err := errors.New("token-file is empty")
			logger.Error("invalid token-file", "path", cfg.tokenFile, "error", err)
			return err
		}
	}

	if !cfg.enabled {
		logger.Info("emad-tak-bridge is disabled by default; pass -enabled=true to connect", "partition", cfg.partition)
		return nil
	}

	client, err := takbridge.Dial(ctx, takbridge.Config{
		Enabled:     true,
		Address:     cfg.takAddr,
		Partition:   cfg.partition,
		TLSCertFile: cfg.tlsCert,
		TLSKeyFile:  cfg.tlsKey,
		TLSCAFile:   cfg.tlsCA,
		ReadTimeout: 10 * time.Second,
	})
	if err != nil {
		logger.Error("tak bridge connection failed", "error", err)
		return err
	}
	defer func() { _ = client.Close() }()

	logger.Info("emad-tak-bridge connected", "addr", cfg.takAddr, "partition", cfg.partition)

	var httpClient *http.Client
	if cfg.ingestURL != "" {
		httpClient = &http.Client{Timeout: 5 * time.Second}
	}

	for {
		if err := ctx.Err(); err != nil {
			return nil
		}
		ev, readErr := client.ReadEvent(ctx)
		if readErr != nil {
			if ctx.Err() != nil || errors.Is(readErr, context.Canceled) {
				return nil
			}
			var netErr net.Error
			if errors.As(readErr, &netErr) && netErr.Timeout() {
				if cfg.once {
					return readErr
				}
				continue
			}
			logger.Error("tak read fatal error", "error", readErr)
			return readErr
		}
		obs, mapErr := takbridge.CoTToObservation(ev, cfg.partition)
		if mapErr != nil {
			logger.Warn("dropped inbound CoT event", "uid", ev.UID, "error", mapErr)
			if cfg.once {
				return mapErr
			}
			continue
		}
		logger.Info("received CoT observation",
			"uid", obs.SourceUID,
			"partition", obs.Partition,
			"callsign", obs.Callsign,
			"lat", obs.Position.Lat,
			"lng", obs.Position.Lng,
		)
		if httpClient != nil {
			if err := postObservation(ctx, httpClient, cfg.ingestURL, bearerToken, obs); err != nil {
				logger.Warn("ingest forward warning", "uid", obs.SourceUID, "error", err)
				if cfg.once {
					return err
				}
			}
		}
		if cfg.once {
			return nil
		}
	}
}

func postObservation(ctx context.Context, hc *http.Client, url, token string, obs takbridge.BridgeObservation) error {
	payload, err := json.Marshal(obs)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return errors.New("unexpected ingest HTTP status: " + resp.Status)
	}
	return nil
}

func main() {
	tokenFile := flag.String("token-file", "", "Optional path to API bearer token for authenticated observation ingestion")
	ingestURL := flag.String("ingest-url", "", "Optional EMAD HTTP endpoint to forward mapped BridgeObservation payloads")
	partitionFlag := flag.String("partition", string(access.ExerciseObservation), "Target partition (EXERCISE_OBSERVATION or EXERCISE_INPUT)")
	takAddr := flag.String("tak-addr", "", "TAK server host:port endpoint")
	tlsCert := flag.String("tls-cert", "", "Path to client TLS certificate PEM")
	tlsKey := flag.String("tls-key", "", "Path to client TLS private key PEM")
	tlsCA := flag.String("tls-ca", "", "Path to TAK server CA certificate PEM")
	enabled := flag.Bool("enabled", false, "Explicitly opt in to TAK/CoT bridging (disabled by default)")
	once := flag.Bool("once", false, "Verify bridge configuration and perform one bounded read/exchange before exiting")
	flag.Parse()

	logger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)

	err := run(ctx, bridgeConfig{
		tokenFile: *tokenFile,
		ingestURL: strings.TrimSpace(*ingestURL),
		partition: access.Partition(strings.TrimSpace(*partitionFlag)),
		takAddr:   *takAddr,
		tlsCert:   *tlsCert,
		tlsKey:    *tlsKey,
		tlsCA:     *tlsCA,
		enabled:   *enabled,
		once:      *once,
	}, logger)
	stop()
	if err != nil {
		os.Exit(1)
	}
}
