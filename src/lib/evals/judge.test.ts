import { describe, it, expect } from 'vitest';
import { buildJudgePrompt, parseVerdict } from './judge';
import type { EvalTrace, GradableCase } from './types';

const usage = { input: 0, output: 0 };
describe('parseVerdict (data-quality judge)', () => {
  it('reads the score and rationale', () => {
    expect(parseVerdict('{"score": 0.85, "rationale": "r"}', usage)).toMatchObject({ score: 0.85, rationale: 'r' });
  });
  it('clamps the score to 0..1', () => {
    expect(parseVerdict('{"score": 1.4, "rationale": "r"}', usage).score).toBe(1);
  });
  it('scores unparseable output as 0 rather than passing it', () => {
    const v = parseVerdict('looks fine', usage);
    expect(v.score).toBe(0);
    expect(v.rationale).toMatch(/^Could not parse judge output/);
  });
  it('recovers the score when the object ends with a stray `,"`', () => {
    const v = parseVerdict('{"score": 0.9, "rationale": "Asked one confirmation for the fresh draft.","}', usage);
    expect(v.score).toBe(0.9);
    expect(v.rationale).toMatch(/^Asked one confirmation/);
  });
  it('recovers the score from an unescaped quote in the rationale', () => {
    expect(parseVerdict('{"score": 0.6, "rationale": "the "Unknown" bucket is off"}', usage).score).toBe(0.6);
  });
  it('tolerates prose around the JSON', () => {
    expect(parseVerdict('Here you go:\n{"score": 0.7, "rationale": "x"}', usage).score).toBe(0.7);
  });
});

describe('buildJudgePrompt', () => {
  const trace: EvalTrace = { runId: 'r', sessionId: 's', status: 'completed', toolCalls: [], finalText: 'ARR is $24.40M.', artifacts: [], tokens: { input: 0, output: 0 }, durationMs: 0 };
  const base: GradableCase = { id: 'c', mode: 'analytics', prompt: 'What is ARR?', judgeRubric: 'States ARR.' };

  it('hands the judge the ground truth when the case has no KPIs', () => {
    const p = buildJudgePrompt(base, trace, 24_404_590.19);
    expect(p).toContain('A trusted reference query computed the correct value to be: 24404590.19.');
  });

  it('tells the judge to leave KPI figures alone, even with a ground truth', () => {
    const c: GradableCase = { ...base, expectKpis: [{ name: 'current total ARR', column: /ARR/, value: 1 }] };
    const p = buildJudgePrompt(c, trace, 24_404_590.19);
    expect(p).toContain('The figures (current total ARR) are checked separately and exactly against a reference query. Do NOT score whether they are right');
    expect(p).not.toContain('24404590.19');
  });

  it('drops the dashboard MODE note\'s ground-truth check only when KPIs grade the figure', () => {
    const check = 'A numeric ground truth must still be stated';
    const dash: GradableCase = { ...base, mode: 'dashboard' };
    expect(buildJudgePrompt(dash, trace, 24_404_590.19)).toContain(check);
    const kpiDash: GradableCase = { ...dash, expectKpis: [{ name: 'current total ARR', column: /ARR/, value: 1 }] };
    const p = buildJudgePrompt(kpiDash, trace, 24_404_590.19);
    expect(p).toContain('MODE: this question was put to the dashboard builder');
    expect(p).not.toContain(check);
  });

  it('omits removed and refused dashboard widgets from the judge prompt', () => {
    const dash: GradableCase = { ...base, mode: 'dashboard' };
    const removedTrace: EvalTrace = {
      ...trace,
      toolCalls: [
        { name: 'add_dashboard_widget', input: { type: 'kpi', title: 'Removed KPI', query: 'SELECT 1' }, result: { widget_id: 'w1' } },
        { name: 'remove_dashboard_widget', input: { widget_id: 'w1' }, result: { success: true } },
        { name: 'add_dashboard_widget', input: { type: 'kpi', title: 'Refused KPI', query: 'SELECT 2' }, result: "Error: The widget wasn't saved", isError: true },
      ],
    };
    const emptyPrompt = buildJudgePrompt(dash, removedTrace, null);
    expect(emptyPrompt).not.toContain('DASHBOARD WIDGETS THE AGENT SAVED');
    expect(emptyPrompt).not.toContain('Removed KPI');
    expect(emptyPrompt).not.toContain('Refused KPI');

    const keptTrace: EvalTrace = {
      ...trace,
      toolCalls: [
        ...removedTrace.toolCalls,
        { name: 'add_dashboard_widget', input: { type: 'kpi', title: 'Saved KPI', query: 'SELECT 3' }, result: { widget_id: 'w2' } },
      ],
    };
    const keptPrompt = buildJudgePrompt(dash, keptTrace, null);
    expect(keptPrompt).toContain('DASHBOARD WIDGETS THE AGENT SAVED');
    expect(keptPrompt).toContain('Saved KPI');
    expect(keptPrompt).not.toContain('Removed KPI');
    expect(keptPrompt).not.toContain('Refused KPI');
  });
});
