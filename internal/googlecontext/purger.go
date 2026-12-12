package googlecontext

import (
	"context"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// PurgeStats reports row counts removed by emad_purge_expired_google_context().
type PurgeStats struct {
	PurgedCache    int64
	PurgedMessages int64
	PurgedThreads  int64
}

// RunPurgeOnce invokes the SECURITY DEFINER purge function directly on pool
// (outside db.Scoped) so expired rows across all scopes are permanently deleted.
func RunPurgeOnce(ctx context.Context, pool *pgxpool.Pool) (PurgeStats, error) {
	var stats PurgeStats
	err := pool.QueryRow(ctx, `SELECT purged_cache, purged_messages, purged_threads FROM emad_purge_expired_google_context()`).
		Scan(&stats.PurgedCache, &stats.PurgedMessages, &stats.PurgedThreads)
	return stats, err
}

// SchemaInstalled checks whether migration 00064 tables exist without failing
// startup on unmigrated environments when the Google sidecar is disabled.
func SchemaInstalled(ctx context.Context, pool *pgxpool.Pool) bool {
	if pool == nil {
		return false
	}
	var reg *string
	if err := pool.QueryRow(ctx, `SELECT to_regclass('public.ephemeral_google_cache')::text`).Scan(&reg); err != nil {
		return false
	}
	return reg != nil && *reg != ""
}

// StartPurger launches a periodic TTL purge goroutine and returns cancel/done handles.
func StartPurger(pool *pgxpool.Pool, logger *slog.Logger, interval time.Duration) (context.CancelFunc, <-chan struct{}) {
	if interval <= 0 {
		interval = 15 * time.Minute
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		run := func() {
			pctx, pCancel := context.WithTimeout(ctx, 10*time.Second)
			defer pCancel()
			stats, err := RunPurgeOnce(pctx, pool)
			if err != nil {
				if ctx.Err() == nil && logger != nil {
					logger.Warn("google context TTL purge failed", "error", err)
				}
				return
			}
			if (stats.PurgedCache > 0 || stats.PurgedMessages > 0 || stats.PurgedThreads > 0) && logger != nil {
				logger.Info("purged expired google context records",
					"cache", stats.PurgedCache,
					"messages", stats.PurgedMessages,
					"threads", stats.PurgedThreads,
				)
			}
		}
		run()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				run()
			}
		}
	}()
	return cancel, done
}
