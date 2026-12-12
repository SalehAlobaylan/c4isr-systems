package googlecontext

import (
	"context"
	"fmt"
	"math"
	"sync"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/apperr"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/config"
	"github.com/jackc/pgx/v5/pgxpool"
)

// BudgetStore reserves and inspects per-SKU daily and monthly Google API call budgets.
type BudgetStore interface {
	Reserve(ctx context.Context, sku SKU, calls int64) error
	Snapshot(ctx context.Context) ([]BudgetSnapshot, float64, float64, error)
}

type skuLimit struct {
	monthlyCap int64
	dailyCap   int64
	freeCap    int64
	ratePer1k  float64
}

func skuLimitsFromConfig(cfg config.GoogleContextConfig) map[SKU]skuLimit {
	return map[SKU]skuLimit{
		SKUEssentials: {
			monthlyCap: cfg.EssentialsMonthlyCap,
			dailyCap:   cfg.EssentialsDailyCap,
			freeCap:    FreeCapEssentials,
			ratePer1k:  RateEssentialsPer1kUSD,
		},
		SKUPro: {
			monthlyCap: cfg.ProMonthlyCap,
			dailyCap:   cfg.ProDailyCap,
			freeCap:    FreeCapPro,
			ratePer1k:  RateProPer1kUSD,
		},
		SKUAggregatePro: {
			monthlyCap: cfg.AggregateMonthlyCap,
			dailyCap:   cfg.AggregateDailyCap,
			freeCap:    FreeCapAggregate,
			ratePer1k:  RateAggregatePer1kUSD,
		},
		SKUResolution: {
			monthlyCap: 100000000,
			dailyCap:   10000000,
			freeCap:    100000000,
			ratePer1k:  0,
		},
	}
}

// EstimateMonthlyUSD calculates Google Maps Platform monthly cost after free caps.
func EstimateMonthlyUSD(sku SKU, monthlyCalls int64, freeCap int64, ratePer1k float64) float64 {
	if monthlyCalls <= freeCap || ratePer1k <= 0 {
		return 0
	}
	billable := float64(monthlyCalls - freeCap)
	return math.Round((billable/1000.0)*ratePer1k*100.0) / 100.0
}

// PostgresBudgetManager enforces hard per-SKU caps via PostgreSQL advisory locks.
type PostgresBudgetManager struct {
	pool   *pgxpool.Pool
	group  string
	limits map[SKU]skuLimit
	now    func() time.Time
}

// NewPostgresBudgetManager builds a PostgreSQL-backed SKU budget governor.
func NewPostgresBudgetManager(pool *pgxpool.Pool, cfg config.GoogleContextConfig) *PostgresBudgetManager {
	group := cfg.BudgetGroup
	if group == "" {
		group = "default"
	}
	return &PostgresBudgetManager{
		pool:   pool,
		group:  group,
		limits: skuLimitsFromConfig(cfg),
		now:    func() time.Time { return time.Now().UTC() },
	}
}

func (m *PostgresBudgetManager) Reserve(ctx context.Context, sku SKU, calls int64) error {
	if calls <= 0 {
		return nil
	}
	lim, ok := m.limits[sku]
	if !ok {
		return apperr.Validation(fmt.Sprintf("unknown Google SKU %q", sku))
	}
	if sku == SKUResolution {
		return nil
	}
	now := m.now().UTC()
	month := now.Format("2006-01")
	day := now.Format("2006-01-02")

	tx, err := m.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))

	lockKey := "google-sku-budget:" + m.group + ":" + string(sku)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, lockKey); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `
		INSERT INTO google_sku_budgets(group_key, sku, period_month, period_day, monthly_cap_calls, daily_cap_calls, monthly_free_cap)
		VALUES($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (group_key, sku) DO NOTHING`,
		m.group, string(sku), month, day, lim.monthlyCap, lim.dailyCap, lim.freeCap,
	); err != nil {
		return err
	}

	var curMonth, curDay string
	var monthlySpent, dailySpent int64
	if err = tx.QueryRow(ctx, `
		SELECT period_month, period_day, monthly_spent_calls, daily_spent_calls
		  FROM google_sku_budgets
		 WHERE group_key = $1 AND sku = $2
		 FOR UPDATE`, m.group, string(sku),
	).Scan(&curMonth, &curDay, &monthlySpent, &dailySpent); err != nil {
		return err
	}
	if curMonth != month {
		monthlySpent = 0
		curMonth = month
	}
	if curDay != day {
		dailySpent = 0
		curDay = day
	}
	if dailySpent+calls > lim.dailyCap {
		return apperr.Conflict(fmt.Sprintf("google_budget_cap_reached: %s daily cap (%d) reached", sku, lim.dailyCap))
	}
	if monthlySpent+calls > lim.monthlyCap {
		return apperr.Conflict(fmt.Sprintf("google_budget_cap_reached: %s monthly cap (%d) reached", sku, lim.monthlyCap))
	}
	if _, err = tx.Exec(ctx, `
		UPDATE google_sku_budgets
		   SET period_month = $3,
		       period_day = $4,
		       monthly_spent_calls = $5,
		       daily_spent_calls = $6,
		       monthly_cap_calls = $7,
		       daily_cap_calls = $8,
		       monthly_free_cap = $9,
		       updated_at = clock_timestamp()
		 WHERE group_key = $1 AND sku = $2`,
		m.group, string(sku), curMonth, curDay, monthlySpent+calls, dailySpent+calls, lim.monthlyCap, lim.dailyCap, lim.freeCap,
	); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (m *PostgresBudgetManager) Snapshot(ctx context.Context) ([]BudgetSnapshot, float64, float64, error) {
	now := m.now().UTC()
	month := now.Format("2006-01")
	day := now.Format("2006-01-02")

	spentBySKU := map[SKU][2]int64{}
	if m.pool != nil {
		rows, err := m.pool.Query(ctx, `
			SELECT sku, period_month, period_day, monthly_spent_calls, daily_spent_calls
			  FROM google_sku_budgets
			 WHERE group_key = $1`, m.group)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var rawSKU, pm, pd string
				var ms, ds int64
				if scanErr := rows.Scan(&rawSKU, &pm, &pd, &ms, &ds); scanErr == nil {
					if pm != month {
						ms = 0
					}
					if pd != day {
						ds = 0
					}
					spentBySKU[SKU(rawSKU)] = [2]int64{ms, ds}
				}
			}
		}
	}

	snaps := buildSnapshots(m.limits, spentBySKU, month, day)
	usd, sar := sumSnapshotsCost(snaps)
	return snaps, usd, sar, nil
}

// MemoryBudgetManager is an in-process thread-safe BudgetStore used in unit tests.
type MemoryBudgetManager struct {
	mu     sync.Mutex
	limits map[SKU]skuLimit
	spent  map[SKU][2]int64
	month  string
	day    string
	now    func() time.Time
}

// NewMemoryBudgetManager builds an in-memory budget governor for deterministic tests.
func NewMemoryBudgetManager(cfg config.GoogleContextConfig) *MemoryBudgetManager {
	nowFn := func() time.Time { return time.Now().UTC() }
	t := nowFn()
	return &MemoryBudgetManager{
		limits: skuLimitsFromConfig(cfg),
		spent:  map[SKU][2]int64{},
		month:  t.Format("2006-01"),
		day:    t.Format("2006-01-02"),
		now:    nowFn,
	}
}

func (m *MemoryBudgetManager) Reserve(_ context.Context, sku SKU, calls int64) error {
	if calls <= 0 || sku == SKUResolution {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	lim, ok := m.limits[sku]
	if !ok {
		return apperr.Validation(fmt.Sprintf("unknown Google SKU %q", sku))
	}
	t := m.now().UTC()
	month := t.Format("2006-01")
	day := t.Format("2006-01-02")
	cur := m.spent[sku]
	if m.month != month {
		cur[0] = 0
		m.month = month
	}
	if m.day != day {
		cur[1] = 0
		m.day = day
	}
	if cur[1]+calls > lim.dailyCap {
		return apperr.Conflict(fmt.Sprintf("google_budget_cap_reached: %s daily cap (%d) reached", sku, lim.dailyCap))
	}
	if cur[0]+calls > lim.monthlyCap {
		return apperr.Conflict(fmt.Sprintf("google_budget_cap_reached: %s monthly cap (%d) reached", sku, lim.monthlyCap))
	}
	cur[0] += calls
	cur[1] += calls
	m.spent[sku] = cur
	return nil
}

func (m *MemoryBudgetManager) Snapshot(_ context.Context) ([]BudgetSnapshot, float64, float64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t := m.now().UTC()
	snaps := buildSnapshots(m.limits, m.spent, t.Format("2006-01"), t.Format("2006-01-02"))
	var usd float64
	for _, s := range snaps {
		usd += s.EstimatedMonthUSD
	}
	usd = math.Round(usd*100.0) / 100.0
	return snaps, usd, math.Round(usd*SARPerUSD*100.0) / 100.0, nil
}

func buildSnapshots(limits map[SKU]skuLimit, spent map[SKU][2]int64, month, day string) []BudgetSnapshot {
	order := []SKU{SKUEssentials, SKUPro, SKUAggregatePro, SKUResolution}
	out := make([]BudgetSnapshot, 0, len(order))
	for _, sku := range order {
		lim := limits[sku]
		cur := spent[sku]
		mRem := lim.monthlyCap - cur[0]
		if mRem < 0 {
			mRem = 0
		}
		dRem := lim.dailyCap - cur[1]
		if dRem < 0 {
			dRem = 0
		}
		usd := EstimateMonthlyUSD(sku, cur[0], lim.freeCap, lim.ratePer1k)
		out = append(out, BudgetSnapshot{
			SKU:               sku,
			PeriodMonth:       month,
			PeriodDay:         day,
			MonthlySpent:      cur[0],
			MonthlyCap:        lim.monthlyCap,
			MonthlyFreeCap:    lim.freeCap,
			MonthlyRemaining:  mRem,
			DailySpent:        cur[1],
			DailyCap:          lim.dailyCap,
			DailyRemaining:    dRem,
			EstimatedMonthUSD: usd,
			EstimatedMonthSAR: math.Round(usd*SARPerUSD*100.0) / 100.0,
		})
	}
	return out
}

func sumSnapshotsCost(snaps []BudgetSnapshot) (float64, float64) {
	var usd float64
	for _, s := range snaps {
		usd += s.EstimatedMonthUSD
	}
	usd = math.Round(usd*100.0) / 100.0
	return usd, math.Round(usd*SARPerUSD*100.0) / 100.0
}
