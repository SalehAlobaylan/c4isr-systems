// Package operational orchestrates EMAD's 5 end-to-end operational solutions:
//   1. Automated Road-Closure Verification & Emergency Reachability Triage
//   2. Spoof-Proof Port Continuity & Dark Ship-to-Ship (STS) Surveillance + AIS Watchboxes
//   3. Coastal Desalination & Industrial Intake Oil-Slick Early Warning
//   4. Dynamic Desert Track Passability & Ephemeral Water Verification
//   5. Self-Hosted Cross-Domain Air/Sea GNSS Degradation Operational Picture
//
// It reuses EMAD's existing PostGIS RLS, arearule/service.go, alerts/service.go,
// and realtime/hub.go plumbing so every finding raises governed alerts and live
// OGC-style process.* progress updates.
package operational

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/alerts"
	"github.com/SalehAlobaylan/c4isr-systems/internal/events"
	"github.com/SalehAlobaylan/c4isr-systems/internal/geospatial"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/apperr"
	platformdb "github.com/SalehAlobaylan/c4isr-systems/internal/platform/db"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/geo"
	"github.com/jackc/pgx/v5/pgxpool"
)

const maxRunnerOutputBytes = 16 << 20

type Service struct {
	Pool      *pgxpool.Pool
	Bus       *events.Dispatcher
	Geofences *geospatial.Service
	Alerts    *alerts.Service
	PythonBin string
	RunnerPy  string
	Logger    *slog.Logger
}

type AlertFootprint struct {
	ID        string  `json:"id"`
	AreaKind  string  `json:"areaKind"`
	Label     string  `json:"label"`
	GeoJSON   string  `json:"geojson"`
	CenterLat float64 `json:"centerLat"`
	CenterLng float64 `json:"centerLng"`
	AreaM2    float64 `json:"areaM2"`
}

func NewService(pool *pgxpool.Pool, bus *events.Dispatcher, geofences *geospatial.Service, alertSvc *alerts.Service, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	pyBin, runner := locatePythonRunner()
	return &Service{
		Pool:      pool,
		Bus:       bus,
		Geofences: geofences,
		Alerts:    alertSvc,
		PythonBin: pyBin,
		RunnerPy:  runner,
		Logger:    logger,
	}
}

func locatePythonRunner() (string, string) {
	runner := ""
	candidates := []string{}
	if wd, err := os.Getwd(); err == nil {
		dir := wd
		for i := 0; i < 6; i++ {
			candidates = append(candidates, filepath.Join(dir, "scripts", "data", "operational_runner.py"))
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		for i := 0; i < 5; i++ {
			candidates = append(candidates, filepath.Join(dir, "scripts", "data", "operational_runner.py"))
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			runner = c
			break
		}
	}
	py := strings.TrimSpace(os.Getenv("EMAD_PYTHON"))
	if py == "" && runner != "" {
		root := filepath.Dir(filepath.Dir(filepath.Dir(runner)))
		for _, venv := range []string{
			filepath.Join(root, ".venv", "Scripts", "python.exe"),
			filepath.Join(root, ".venv", "bin", "python"),
		} {
			if _, err := os.Stat(venv); err == nil {
				py = venv
				break
			}
		}
	}
	if py == "" {
		if p, err := exec.LookPath("python"); err == nil {
			py = p
		} else if p, err := exec.LookPath("python3"); err == nil {
			py = p
		} else {
			py = "python"
		}
	}
	return py, runner
}

func requirePublic(ctx context.Context) error {
	if err := access.Require(ctx, "sources.read"); err != nil {
		return err
	}
	r, err := access.ResourceFrom(ctx)
	if err != nil {
		return err
	}
	if r.Partition != access.PublicEvidence {
		return apperr.Forbidden("operational solutions require Public Context (PUBLIC_EVIDENCE)")
	}
	return nil
}

func (s *Service) runPython(ctx context.Context, command string, payload any, out any) error {
	if s.RunnerPy == "" {
		return apperr.New(apperr.CodeInternal, "operational_runner.py not found in workspace")
	}
	runCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	inBytes, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	cmd := exec.CommandContext(runCtx, s.PythonBin, s.RunnerPy, command)
	cmd.Stdin = bytes.NewReader(inBytes)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &limitedBuffer{buf: &stdout, max: maxRunnerOutputBytes}
	cmd.Stderr = &limitedBuffer{buf: &stderr, max: 64 << 10}
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return fmt.Errorf("operational runner %s failed: %s", command, msg)
	}
	if err := json.Unmarshal(stdout.Bytes(), out); err != nil {
		return fmt.Errorf("decode operational runner %s output: %w", command, err)
	}
	return nil
}

type limitedBuffer struct {
	buf *bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if l.buf.Len()+len(p) > l.max {
		return 0, io.ErrShortBuffer
	}
	return l.buf.Write(p)
}

func (s *Service) emitProcess(ctx context.Context, topic, processID, title, stage string, progress float64, findings *int, errCode string) {
	if s.Bus == nil {
		return
	}
	s.Bus.Publish(ctx, events.ProcessLifecycle{
		At:            time.Now().UTC(),
		EventTopic:    topic,
		ProcessID:     processID,
		Kind:          "operational_solution",
		Title:         title,
		Progress:      progress,
		Stage:         stage,
		FindingsSoFar: findings,
		ErrorCode:     errCode,
	})
}

type seedGeofenceSpec struct {
	Key              string
	Name             string
	Type             geospatial.Type
	Severity         geospatial.Severity
	Polygon          []geo.Point
	AllowedAreaKinds []string
}

func rectPolygon(west, south, east, north float64) []geo.Point {
	return []geo.Point{
		{Lng: west, Lat: south},
		{Lng: east, Lat: south},
		{Lng: east, Lat: north},
		{Lng: west, Lat: north},
		{Lng: west, Lat: south},
	}
}

var defaultProtectionGeofences = []seedGeofenceSpec{
	{
		Key:              "jubail-swcc-intake",
		Name:             "Jubail SWCC Desalination Intake Protection Zone",
		Type:             geospatial.TypeProtected,
		Severity:         geospatial.SeverityCritical,
		Polygon:          rectPolygon(49.68, 26.82, 49.92, 27.04),
		AllowedAreaKinds: []string{"oil_slick", "environmental", "hazard"},
	},
	{
		Key:              "ras-al-khair-intake",
		Name:             "Ras Al-Khair Desalination & Power Intake Zone",
		Type:             geospatial.TypeProtected,
		Severity:         geospatial.SeverityCritical,
		Polygon:          rectPolygon(49.16, 27.46, 49.36, 27.64),
		AllowedAreaKinds: []string{"oil_slick", "environmental", "hazard"},
	},
	{
		Key:              "jeddah-shoaiba-intake",
		Name:             "Jeddah & Shoaiba Desalination Intake Zone",
		Type:             geospatial.TypeProtected,
		Severity:         geospatial.SeverityCritical,
		Polygon:          rectPolygon(38.94, 20.58, 39.62, 21.80),
		AllowedAreaKinds: []string{"oil_slick", "environmental", "hazard"},
	},
	{
		Key:              "yanbu-intake",
		Name:             "Yanbu Industrial Intake Protection Zone",
		Type:             geospatial.TypeProtected,
		Severity:         geospatial.SeverityCritical,
		Polygon:          rectPolygon(38.10, 23.88, 38.34, 24.08),
		AllowedAreaKinds: []string{"oil_slick", "environmental", "hazard"},
	},
	{
		Key:              "jazan-intake",
		Name:             "Jazan Coastal Intake Protection Zone",
		Type:             geospatial.TypeProtected,
		Severity:         geospatial.SeverityCritical,
		Polygon:          rectPolygon(42.38, 16.82, 42.62, 17.04),
		AllowedAreaKinds: []string{"oil_slick", "environmental", "hazard"},
	},
	{
		Key:              "riyadh-hospital-srca",
		Name:             "Riyadh Hospital & SRCA Emergency Access Corridor",
		Type:             geospatial.TypeProtected,
		Severity:         geospatial.SeverityHigh,
		Polygon:          rectPolygon(46.54, 24.60, 46.80, 24.80),
		AllowedAreaKinds: []string{"road_closure", "infrastructure", "weather", "hazard"},
	},
	{
		Key:              "jubail-port-anchorage",
		Name:             "Jubail Commercial Port & Offshore Anchorage Watch",
		Type:             geospatial.TypeSurveillance,
		Severity:         geospatial.SeverityHigh,
		Polygon:          rectPolygon(49.48, 26.72, 50.08, 27.06),
		AllowedAreaKinds: []string{"dark_maritime", "hazard"},
	},
	{
		Key:              "arabian-gulf-red-sea-gnss",
		Name:             "Arabian Gulf & Red Sea Aviation/Maritime GNSS Corridor",
		Type:             geospatial.TypeSurveillance,
		Severity:         geospatial.SeverityHigh,
		Polygon:          rectPolygon(38.0, 20.5, 51.0, 28.0),
		AllowedAreaKinds: []string{"gnss_degradation"},
	},
}

// EnsureProtectionGeofences idempotently registers Saudi desalination, hospital,
// port, and GNSS protection geofences in the current scope so arearule/service.go
// automatically raises governed alerts when operational findings overlap them.
func (s *Service) EnsureProtectionGeofences(ctx context.Context) ([]geospatial.Geofence, error) {
	if s.Geofences == nil {
		return nil, nil
	}
	projCtx := access.Projection(ctx)
	existing, _, err := s.Geofences.List(projCtx, 500, 0)
	if err != nil {
		return nil, err
	}
	byKey := map[string]geospatial.Geofence{}
	for _, g := range existing {
		if k, ok := g.Metadata["operationalSeedKey"].(string); ok && k != "" {
			byKey[k] = g
		}
	}
	out := make([]geospatial.Geofence, 0, len(defaultProtectionGeofences))
	for _, spec := range defaultProtectionGeofences {
		if g, ok := byKey[spec.Key]; ok {
			if s.Pool != nil && len(spec.AllowedAreaKinds) > 0 {
				if _, hasKinds := g.Metadata["allowedAreaKinds"]; !hasKinds {
					patch, _ := json.Marshal(map[string]any{"allowedAreaKinds": spec.AllowedAreaKinds})
					_, _ = platformdb.Scoped(s.Pool).Exec(projCtx, `UPDATE geofences SET metadata = metadata || $2::jsonb WHERE id = $1`, g.ID, patch)
				}
			}
			out = append(out, g)
			continue
		}
		active := true
		created, cErr := s.Geofences.Create(projCtx, geospatial.CreateInput{
			Name:     spec.Name,
			Type:     spec.Type,
			Severity: spec.Severity,
			Polygon:  spec.Polygon,
			Active:   &active,
			Metadata: map[string]any{
				"operationalSeedKey": spec.Key,
				"seededBy":           "emad.operational.v1",
				"allowedAreaKinds":   spec.AllowedAreaKinds,
			},
		})
		if cErr != nil {
			s.Logger.Warn("operational: seed protection geofence failed", "key", spec.Key, "error", cErr)
			continue
		}
		out = append(out, created)
	}
	return out, nil
}

// publishAreaAlerts routes operational finding footprints through EMAD's native
// events.TopicObservationReceived -> arearule.Service -> alerts.Service pipeline.
func (s *Service) publishAreaAlerts(ctx context.Context, runID, sourceID string, footprints []AlertFootprint) int {
	if s.Bus == nil || len(footprints) == 0 {
		return 0
	}
	_, _ = s.EnsureProtectionGeofences(ctx)
	now := time.Now().UTC()
	emitted := 0
	for _, fp := range footprints {
		if strings.TrimSpace(fp.GeoJSON) == "" || strings.TrimSpace(fp.AreaKind) == "" {
			continue
		}
		s.Bus.Publish(ctx, events.ObservationReceived{
			At:            now,
			ObservationID: runID + ":" + fp.ID,
			SourceID:      sourceID,
			Type:          fp.AreaKind,
			ObservedAt:    now,
			ReceivedAt:    now,
			AreaKind:      fp.AreaKind,
			AreaGeoJSON:   fp.GeoJSON,
			AreaMeters2:   fp.AreaM2,
			AreaCenter:    geo.Point{Lat: fp.CenterLat, Lng: fp.CenterLng},
		})
		emitted++
	}
	return emitted
}
