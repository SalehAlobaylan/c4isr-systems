package googlecontext

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// CopilotPlan represents the bounded set of tool actions an LLM/planner requests.
type CopilotPlan struct {
	SearchQuery      string
	ComputeRoute     bool
	SearchAlongRoute bool
	ResolveNames     []string
	ResolveURLs      []string
	CustomNarrative  string
}

// LLMClient abstracts bilingual query planning / grounded answer synthesis.
// External implementations MUST be zero-data-retention attested (SST §10.3.2).
type LLMClient interface {
	Plan(ctx context.Context, req CopilotAskRequest, open OpenAreaMetrics) (CopilotPlan, error)
	Synthesize(ctx context.Context, req CopilotAskRequest, open OpenAreaMetrics, toolSummaries []string, links []SourceLink) (string, error)
}

// DeterministicPlanner provides a fast, zero-external-LLM bilingual (Arabic/English)
// planner and grounded briefing synthesizer with deterministic tool bounds.
type DeterministicPlanner struct{}

func (DeterministicPlanner) Plan(_ context.Context, req CopilotAskRequest, _ OpenAreaMetrics) (CopilotPlan, error) {
	prompt := strings.TrimSpace(req.Prompt)
	low := strings.ToLower(prompt)
	plan := CopilotPlan{SearchQuery: prompt}

	if req.Origin != "" && req.Destination != "" {
		plan.ComputeRoute = true
		if strings.Contains(low, "along") || strings.Contains(low, "corridor") || strings.Contains(prompt, "على الطريق") || strings.Contains(prompt, "مسار") {
			plan.SearchAlongRoute = true
		}
	}
	for _, token := range strings.Fields(prompt) {
		if strings.Contains(token, "maps.app.goo.gl") || strings.Contains(token, "google.com/maps") {
			plan.ResolveURLs = append(plan.ResolveURLs, strings.Trim(token, ".,;:()[]\"'"))
		}
	}
	return plan, nil
}

func (DeterministicPlanner) Synthesize(_ context.Context, req CopilotAskRequest, open OpenAreaMetrics, toolSummaries []string, links []SourceLink) (string, error) {
	isArabic := strings.EqualFold(req.LanguageCode, "ar") || containsArabic(req.Prompt)
	var b strings.Builder
	if isArabic {
		b.WriteString(fmt.Sprintf("ملخص السياق المكاني لمنطقة الدراسة (%.2f كم² — %d معلم مفتوح في EMAD):\n\n", open.AreaKm2, open.PlaceFeatureCount+open.ReferenceFeatureCount))
	} else {
		b.WriteString(fmt.Sprintf("Study-area grounded briefing (%.2f km² — %d owned EMAD open features):\n\n", open.AreaKm2, open.PlaceFeatureCount+open.ReferenceFeatureCount))
	}
	for _, s := range toolSummaries {
		if strings.TrimSpace(s) != "" {
			b.WriteString("- ")
			b.WriteString(strings.TrimSpace(s))
			b.WriteString("\n")
		}
	}
	if len(links) > 0 {
		if isArabic {
			b.WriteString(fmt.Sprintf("\nالمصادر الموثقة من Google Maps (%d رابط مرفق أدناه).", len(links)))
		} else {
			b.WriteString(fmt.Sprintf("\nGrounded via Google Maps (%d verified source links attached below).", len(links)))
		}
	}
	return strings.TrimSpace(b.String()), nil
}

// OpenAICompatibleLLM calls a zero-data-retention OpenAI-compatible chat endpoint
// strictly for synthesizing grounded responses from EMAD-bounded tool outputs.
type OpenAICompatibleLLM struct {
	Endpoint   string
	Model      string
	APIKey     string
	HTTPClient *http.Client
	fallback   DeterministicPlanner
}

func (o *OpenAICompatibleLLM) Plan(ctx context.Context, req CopilotAskRequest, open OpenAreaMetrics) (CopilotPlan, error) {
	// Keep tool selection deterministic and strictly allowlisted (never invokes lookup_weather).
	return o.fallback.Plan(ctx, req, open)
}

func (o *OpenAICompatibleLLM) Synthesize(ctx context.Context, req CopilotAskRequest, open OpenAreaMetrics, toolSummaries []string, links []SourceLink) (string, error) {
	if o.Endpoint == "" || o.APIKey == "" {
		return o.fallback.Synthesize(ctx, req, open, toolSummaries, links)
	}
	model := o.Model
	if model == "" {
		model = "gpt-4o-mini"
	}
	client := o.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	systemPrompt := "You are EMAD's Area Context Copilot. Summarize the provided grounded Google Maps tool results alongside EMAD's open GIS counts concisely in the user's language (Arabic or English). Do not fabricate coordinates or data outside the provided tool outputs. Preserve attribution to Google Maps."
	userPayload := fmt.Sprintf("Prompt: %s\nEMAD open area metrics: %.2f km2, %d open places, %d reference features.\nGoogle Maps tool outputs:\n%s",
		req.Prompt, open.AreaKm2, open.PlaceFeatureCount, open.ReferenceFeatureCount, strings.Join(toolSummaries, "\n"))

	body, _ := json.Marshal(map[string]any{
		"model": model,
		"messages": []map[string]string{
			{"role": "system", "content": systemPrompt},
			{"role": "user", "content": userPayload},
		},
		"temperature": 0.2,
	})
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(o.Endpoint, "/")+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return o.fallback.Synthesize(ctx, req, open, toolSummaries, links)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+o.APIKey)

	resp, err := client.Do(httpReq)
	if err != nil {
		return o.fallback.Synthesize(ctx, req, open, toolSummaries, links)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return o.fallback.Synthesize(ctx, req, open, toolSummaries, links)
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if json.Unmarshal(raw, &parsed) == nil && len(parsed.Choices) > 0 && strings.TrimSpace(parsed.Choices[0].Message.Content) != "" {
		return strings.TrimSpace(parsed.Choices[0].Message.Content), nil
	}
	return o.fallback.Synthesize(ctx, req, open, toolSummaries, links)
}

func containsArabic(s string) bool {
	for _, r := range s {
		if r >= 0x0600 && r <= 0x06FF {
			return true
		}
	}
	return false
}
