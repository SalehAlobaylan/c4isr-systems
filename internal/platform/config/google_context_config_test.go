package config

import "testing"

func TestGoogleContextDefaultsDisabled(t *testing.T) {
	t.Setenv("C4ISR_DATABASE_URL", "postgres://c4isr:c4isr@localhost:5433/c4isr?sslmode=disable")
	t.Setenv("C4ISR_ENV", "development")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if cfg.GoogleContext.Enabled {
		t.Fatal("GoogleContext.Enabled should default to false")
	}
	if cfg.GoogleContext.ProEnabled || cfg.GoogleContext.AllowWeatherTool || cfg.GoogleContext.CompositeMapOverlay {
		t.Fatal("ProEnabled, AllowWeatherTool, and CompositeMapOverlay must default to false")
	}
	if cfg.GoogleContext.EssentialsMonthlyCap != 9500 || cfg.GoogleContext.ProMonthlyCap != 4500 || cfg.GoogleContext.AggregateMonthlyCap != 4500 {
		t.Fatalf("unexpected default free-tier caps: %+v", cfg.GoogleContext)
	}
	if cfg.GoogleContext.MaxToolsPerPrompt != 4 {
		t.Fatalf("MaxToolsPerPrompt = %d, want 4", cfg.GoogleContext.MaxToolsPerPrompt)
	}
}

func TestGoogleContextValidationEnforcesAPIKeyAndZeroRetention(t *testing.T) {
	t.Setenv("C4ISR_DATABASE_URL", "postgres://c4isr:c4isr@localhost:5433/c4isr?sslmode=disable")
	t.Setenv("C4ISR_ENV", "development")
	t.Setenv("C4ISR_GOOGLE_CONTEXT_ENABLED", "true")

	if _, err := Load(); err == nil {
		t.Fatal("expected error when C4ISR_GOOGLE_MAPS_API_KEY is missing")
	}

	t.Setenv("C4ISR_GOOGLE_MAPS_API_KEY", "demo-key-123")
	t.Setenv("C4ISR_COPILOT_LLM_PROVIDER", "openai_compatible")
	t.Setenv("C4ISR_COPILOT_LLM_API_KEY", "llm-secret")
	if _, err := Load(); err == nil {
		t.Fatal("expected error when external LLM provider lacks C4ISR_COPILOT_LLM_ZERO_RETENTION_ATTESTED=true")
	}

	t.Setenv("C4ISR_COPILOT_LLM_ZERO_RETENTION_ATTESTED", "true")
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() with valid zero-retention config error = %v", err)
	}
	if !cfg.GoogleContext.Enabled || !cfg.GoogleContext.CopilotLLMZeroRetention {
		t.Fatalf("unexpected GoogleContext config: %+v", cfg.GoogleContext)
	}
}
