import { describe, expect, it } from 'vitest';
import { RUN_SURFACES, resolveRunSurface, surfaceAllowsAskUser, surfaceAllowsPlanTools, surfaceEditsPapers, surfaceSavesChatAsPaper, surfaceWritesMemories } from './run-surface';

const DASH = '00000000-0000-0000-0000-000000000001';
const WF = '00000000-0000-0000-0000-000000000002';

describe('resolveRunSurface', () => {
  it('returns the entry itself for non-web entries, ignoring mode flags', () => {
    expect(resolveRunSurface('mcp')).toBe('mcp');
    expect(resolveRunSurface('slack')).toBe('slack');
    expect(resolveRunSurface('monitor')).toBe('monitor');
    expect(resolveRunSurface('eval', { dashboardId: DASH, isCertificationReview: true })).toBe('eval');
  });

  it('maps a bare web run to chat', () => {
    expect(resolveRunSurface('web')).toBe('chat');
    expect(resolveRunSurface('web', { dashboardId: null, workflowId: null })).toBe('chat');
  });

  it('maps each single web flag to its surface', () => {
    expect(resolveRunSurface('web', { dashboardId: DASH })).toBe('dashboard');
    expect(resolveRunSurface('web', { isDashboardDrilldown: true })).toBe('drilldown');
    expect(resolveRunSurface('web', { workflowId: WF })).toBe('workflow');
    expect(resolveRunSurface('web', { isBuilder: true })).toBe('builder');
    expect(resolveRunSurface('web', { isCertificationReview: true, dashboardId: DASH })).toBe('certification');
    expect(resolveRunSurface('web', { isCertificationFix: true, dashboardId: DASH })).toBe('certification');
  });

  it('applies precedence when several web flags are set', () => {
    expect(resolveRunSurface('web', { dashboardId: DASH, isDashboardDrilldown: true })).toBe('drilldown');
    expect(resolveRunSurface('web', { dashboardId: DASH, workflowId: WF })).toBe('workflow');
    expect(resolveRunSurface('web', { workflowId: WF, isBuilder: true })).toBe('builder');
    expect(
      resolveRunSurface('web', { dashboardId: DASH, workflowId: WF, isBuilder: true, isDashboardDrilldown: true, isCertificationReview: true }),
    ).toBe('certification');
  });

  it('treats an empty-string id as unset', () => {
    expect(resolveRunSurface('web', { dashboardId: '', workflowId: '' })).toBe('chat');
  });

  it('only ever returns a declared surface', () => {
    const entries = ['web', 'mcp', 'slack', 'eval', 'monitor'] as const;
    for (const e of entries) expect(RUN_SURFACES).toContain(resolveRunSurface(e, { dashboardId: DASH }));
  });
});

describe('surfaceSavesChatAsPaper', () => {
  it("is the web chat's, a dashboard chart's drill-down chat included", () => {
    expect(surfaceSavesChatAsPaper('chat')).toBe(true);
    expect(surfaceSavesChatAsPaper('drilldown')).toBe(true);
    for (const s of RUN_SURFACES.filter((x) => x !== 'chat' && x !== 'drilldown')) expect(surfaceSavesChatAsPaper(s), s).toBe(false);
    expect(surfaceSavesChatAsPaper(null)).toBe(false);
    expect(surfaceSavesChatAsPaper(undefined)).toBe(false);
  });
});

describe('surfaceAllowsAskUser', () => {
  it('allows the clickable web surfaces', () => {
    for (const s of ['chat', 'dashboard', 'drilldown', 'builder']) expect(surfaceAllowsAskUser(s)).toBe(true);
  });

  it('refuses surfaces with no one to click, and unknown values', () => {
    for (const s of ['mcp', 'slack', 'eval', 'workflow', 'certification', null, undefined, 'nope']) {
      expect(surfaceAllowsAskUser(s)).toBe(false);
    }
  });
});

describe('surfaceAllowsPlanTools', () => {
  it('gives the plan tools to the interactive web surfaces only', () => {
    for (const s of ['chat', 'dashboard', 'drilldown', 'builder']) expect(surfaceAllowsPlanTools(s)).toBe(true);
    for (const s of ['mcp', 'slack', 'eval', 'workflow', 'certification', null, undefined]) {
      expect(surfaceAllowsPlanTools(s)).toBe(false);
    }
  });
});

describe('surfaceWritesMemories', () => {
  it('is false for eval, workflow, paper and monitor runs', () => {
    expect(surfaceWritesMemories('eval')).toBe(false);
    expect(surfaceWritesMemories(resolveRunSurface('web', { workflowId: WF }))).toBe(false);
    expect(surfaceWritesMemories('paper')).toBe(false);
    expect(surfaceWritesMemories('monitor')).toBe(false);
    for (const s of RUN_SURFACES.filter((s) => s !== 'eval' && s !== 'workflow' && s !== 'paper' && s !== 'monitor')) {
      expect(surfaceWritesMemories(s)).toBe(true);
    }
  });
});

describe('monitor surface', () => {
  // A monitor run acts as its owner on a timer: nobody to click a card or
  // watch a plan, and nothing it reads may teach other chats or edit a paper.
  it('gets no interactive tools, writes no memories and edits no paper', () => {
    expect(RUN_SURFACES).toContain('monitor');
    expect(surfaceAllowsAskUser('monitor')).toBe(false);
    expect(surfaceAllowsPlanTools('monitor')).toBe(false);
    expect(surfaceWritesMemories('monitor')).toBe(false);
    expect(surfaceEditsPapers('monitor')).toBe(false);
    expect(surfaceSavesChatAsPaper('monitor')).toBe(false);
  });
});
