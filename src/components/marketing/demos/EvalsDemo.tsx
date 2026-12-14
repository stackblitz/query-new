'use client';

import { Circle, CircleCheck, CircleX, FlaskConical, LoaderCircle, Play, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  AdminCard,
  AdminFrame,
  AssistantMessage,
  ReplicaComposer,
  ReplicaDialog,
  ReplicaDiff,
  ReplicaHeader,
  ReplicaSidebar,
  ReplicaToast,
  Steps,
  UserMessage,
} from '../app-replica';
import { DemoWindow, WIDE, useTimeline, type CursorState, type Focus } from '../demo-kit';
import { cn } from '@/lib/utils';

/*
 * The eval work in flight: Save as eval (#560, chat/SaveAsEvalDialog.tsx) into
 * evals.yaml (#559) through the config review, then a run of the org's cases
 * (#561). The Evals page itself is not built yet; its scene uses
 * the admin pages' own patterns until it lands.
 */

// menu, figures, case YAML, review, saved, run, failure, score
const DURATIONS = [1800, 3000, 2600, 2400, 1500, 3400, 3000, 3000];

const FOCUS: Focus[] = [
  { x: 40, y: 40, w: 58, h: 50 },
  { x: 19, y: 14, w: 62, h: 52 },
  { x: 19, y: 40, w: 62, h: 54 },
  { x: 19, y: 5, w: 62, h: 58 },
  WIDE,
  WIDE,
  { x: 27, y: 52, w: 70, h: 24 },
  WIDE,
];

const CURSOR: CursorState[] = [
  { x: 83, y: 63 },
  { x: 30, y: 38 },
  { x: 74, y: 93 },
  { x: 74, y: 60 },
  { x: 74, y: 60, hidden: true },
  { x: 90, y: 30 },
  { x: 90, y: 30, hidden: true },
  { x: 90, y: 30, hidden: true },
];

const QUESTION = 'What is our total addressable market?';

const CASE_YAML = `- id: tam
  question: What is our total addressable market?
  expect:
    kpis:
      - name: TAM
        column: TAM_USD
        referenceSql: >-
          SELECT SUM(icp_households) * 480 AS tam_usd
          FROM marts.cube_icp_by_metro
          WHERE dim_metro_pop_band = '1m_plus' AND …
        tolerance: 0.01
    tools:
      mustCall: [run_sql]
  rubric: Gives the TAM in dollars and says the ICP count is an estimate.`;

// Illustrative cases for a startup sizing its market from the public BigQuery US Census data (bigquery-public-data.census_bureau_acs).
const CASES: [string, string[], 'pass' | 'fail'][] = [
  [QUESTION, ['kpi', 'tools', 'rubric'], 'pass'],
  ['How many US households fit our ICP?', ['kpi'], 'pass'],
  ['Which large metro has the most ICP households per 1,000?', ['facts'], 'pass'],
  ['How many ICP households are in Austin?', ['kpi'], 'pass'],
  ['What is our serviceable market in the top 20 metros?', ['kpi', 'rubric'], 'fail'],
  ['How much has remote work grown since 2019?', ['kpi', 'rubric'], 'pass'],
  ['Which launch metro has the lowest median rent?', ['facts'], 'pass'],
];

export function EvalsDemo() {
  const { ref, step } = useTimeline(DURATIONS);
  const scene = step <= 4 ? 'chat' : 'evals';

  return (
    <DemoWindow
      timelineRef={ref}
      url={scene === 'chat' ? 'nookly.query.new/chat/tam' : 'nookly.query.new/settings/admin/evals'}
      width={1280}
      height={800}
      focus={FOCUS[step]}
      cursor={CURSOR[step]}
      label="A data expert saves a trusted answer as an eval case: its figure is matched to the query result and checked with reference SQL, and the case is reviewed into evals.yaml. Later the org's cases run against the warehouse and one fails because its figure no longer matches."
    >
      {scene === 'chat' ? <ChatScene step={step} /> : <EvalsScene step={step} />}
    </DemoWindow>
  );
}

function ChatScene({ step }: { step: number }) {
  return (
    <div className="flex size-full">
      <ReplicaSidebar
        conversations={[
          ['Total addressable market', '15:40'],
          ['Market size and launch metro', '14:14'],
          ['Seed deck: market slide', '11:02'],
        ]}
      />
      <div className="relative flex min-w-0 flex-1 flex-col">
        <ReplicaHeader title="Total addressable market" />
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <div className="absolute inset-x-0 bottom-0 py-4">
            <UserMessage initials="DP" name="Dev Patel" time="15:40">{QUESTION}</UserMessage>
            <div className="-mt-4">
              <AssistantMessage
                menu={step === 0}
                steps={<Steps headline="Checked its findings against its own queries" rows={['Ran 2 queries on BigQuery']} open={false} />}
              >
                <p className="my-2 leading-relaxed">
                  <strong>$2.8B</strong> a year: an estimated 5.9M US households fit your ICP, at $40 a month. The top 20 metros hold $1.7B
                  of it, your serviceable market.
                </p>
                {step === 0 && (
                  <div className="absolute right-1.5 top-9 z-10 min-w-[140px] overflow-hidden rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md animate-in fade-in zoom-in-95">
                    <div className="flex items-center rounded-sm bg-accent px-2 py-1.5 text-sm"><FlaskConical className="mr-2 h-4 w-4" /> Save as eval</div>
                    <div className="flex items-center rounded-sm px-2 py-1.5 text-sm text-destructive"><Trash2 className="mr-2 h-4 w-4" /> Delete</div>
                  </div>
                )}
              </AssistantMessage>
            </div>
          </div>
        </div>
        <ReplicaComposer />
      </div>

      {(step === 1 || step === 2) && <SaveAsEvalDialog scrolled={step === 2} />}
      {step === 3 && (
        <ReplicaDialog
          title="Review changes to evals.yaml"
          description="Saving stores a new org config version with this evals.yaml; the other files stay as they are. Earlier versions stay in Config history."
          footer={
            <>
              <Button variant="outline" tabIndex={-1}>Keep editing</Button>
              <Button tabIndex={-1}>Save new version</Button>
            </>
          }
        >
          <div className="space-y-1">
            <p className="text-sm font-medium">Your changes</p>
            <ReplicaDiff
              file="evals.yaml"
              hunk="@@ -41,0 +42,8 @@"
              lines={[
                ['+', '  - id: tam'],
                ['+', '    question: What is our total addressable market?'],
                ['+', '    expect:'],
                ['+', '      kpis:'],
                ['+', '        - name: TAM'],
                ['+', '          column: TAM_USD'],
                ['+', '          referenceSql: SELECT SUM(icp_households) * 480 AS tam_usd …'],
                ['+', '      tools: { mustCall: [run_sql] }'],
              ]}
            />
          </div>
          <div className="space-y-2">
            <p className="text-sm font-medium">Note (optional)</p>
            <div className="flex h-9 items-center rounded-field border border-input px-3 text-sm">Saved from &ldquo;Total addressable market&rdquo;</div>
          </div>
        </ReplicaDialog>
      )}
      {step === 4 && (
        <div className="absolute bottom-6 left-1/2 z-30 -translate-x-1/2 animate-in fade-in slide-in-from-bottom-2">
          <ReplicaToast>Saved evals.yaml as org config version 44</ReplicaToast>
        </div>
      )}
    </div>
  );
}

function SaveAsEvalDialog({ scrolled }: { scrolled: boolean }) {
  return (
    <ReplicaDialog
      title="Save as eval case"
      description="Adds a case to evals.yaml. An eval run asks the question again and checks the new answer against what you keep here; the agent is never shown the expectations."
      footer={
        <>
          <Button variant="outline" tabIndex={-1}>Cancel</Button>
          <Button tabIndex={-1}>Review and save</Button>
        </>
      }
    >
      <div className="h-[520px] overflow-hidden">
        <div className="space-y-5 transition-transform duration-1000 ease-[cubic-bezier(.65,0,.35,1)]" style={{ transform: scrolled ? 'translateY(-330px)' : 'none' }}>
          <section className="space-y-2">
            <h3 className="text-sm font-medium">Question</h3>
            <div className="whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-2 text-sm">{QUESTION}</div>
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-medium">Figures</h3>
            <p className="text-xs text-muted-foreground">
              Figures in the answer that match a query result. Keep a <b>fixed value</b>, which goes stale as the data changes, or <b>reference SQL</b>,
              which runs again when the case is graded.
            </p>
            <ul className="space-y-3">
              <KpiRow checked name="TAM" detail={'TAM_USD = 2,831,040,000 (shown as "$2.8B", query 1)'} reference />
              <KpiRow name="ICP households by metro" detail={'ICP_HOUSEHOLDS = 101,200 (shown as "101K in Austin", query 2)'} note="From a 20-row result. Only figures from one-row results are graded." />
              <KpiRow name="ICP households" detail={'ICP_HOUSEHOLDS_TOTAL = 5,898,000 (shown as "5.9M", query 1)'} reference />
            </ul>
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-medium">Other checks</h3>
            <label className="flex items-center gap-2 text-sm"><Checkbox checked /> The answer must query the warehouse (run_sql)</label>
            <p className="pt-1 text-sm font-medium">Rubric (optional)</p>
            <div className="min-h-14 rounded-field border border-input px-3 py-2 text-sm">Gives the TAM in dollars and says the ICP count is an estimate.</div>
          </section>

          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium">Case YAML</p>
              <span className="text-xs text-muted-foreground">Follows the choices above until you edit it.</span>
            </div>
            <pre className="min-h-48 rounded-field border border-input px-3 py-2 font-mono text-xs leading-5">{CASE_YAML}</pre>
            <p className="text-xs text-muted-foreground">The case is valid with the rest of evals.yaml.</p>
          </section>
        </div>
      </div>
    </ReplicaDialog>
  );
}

function KpiRow({ name, detail, checked = false, reference = false, note }: { name: string; detail: string; checked?: boolean; reference?: boolean; note?: string }) {
  return (
    <li className="space-y-1.5 rounded-md border border-border p-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Checkbox checked={checked} />
        <span className="flex h-7 w-48 items-center rounded-field border border-input px-2 text-sm">{name}</span>
        <span className="font-mono text-xs text-muted-foreground">{detail}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-6 text-xs">
        <span className="flex items-center gap-1.5"><Radio on={!reference} /> Fixed value</span>
        <span className={cn('flex items-center gap-1.5', !reference && !checked && 'text-muted-foreground')}><Radio on={reference} /> Reference SQL</span>
        <span className="flex items-center gap-1.5">Tolerance <span className="flex h-7 w-20 items-center rounded-field border border-input px-2">0.01</span></span>
      </div>
      {note && <p className="pl-6 text-xs text-amber-700">{note}</p>}
    </li>
  );
}

function Checkbox({ checked = false }: { checked?: boolean }) {
  return (
    <span className={cn('flex size-4 shrink-0 items-center justify-center rounded-[4px] border shadow-xs', checked ? 'border-primary bg-primary text-primary-foreground' : 'border-input')}>
      {checked && <svg viewBox="0 0 16 16" className="size-3" fill="none" stroke="currentColor" strokeWidth="2.4"><path d="M3.5 8.5l3 3 6-7" /></svg>}
    </span>
  );
}

function Radio({ on }: { on: boolean }) {
  return (
    <span className="flex size-3.5 items-center justify-center rounded-full border border-input">
      {on && <span className="size-2 rounded-full bg-primary" />}
    </span>
  );
}

function EvalsScene({ step }: { step: number }) {
  const running = step === 5;
  return (
    <AdminFrame active="Evals">
      <AdminCard title="Evals" description="Run the cases in evals.yaml against your warehouse. The agent is only ever asked the questions, never shown what is expected.">
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <span className="font-mono text-xs text-muted-foreground">evals.yaml · v44 · 12 cases</span>
            <Button size="sm" tabIndex={-1} className={cn(running && 'opacity-60')}>
              {running ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />} {running ? 'Running…' : 'Run all cases'}
            </Button>
          </div>
          <div className="divide-y divide-border rounded-md border border-border">
            {CASES.map(([question, checks, result], i) => (
              <div key={question} className={cn('px-3 py-2.5', step >= 6 && result === 'fail' && 'bg-destructive/5')}>
                <div className="flex items-center gap-3">
                  <CaseIcon state={running ? (i < 3 ? result : i < 5 ? 'running' : 'queued') : result} />
                  <span className="min-w-0 flex-1 truncate text-sm">{question}</span>
                  <span className="flex gap-1">{checks.map((c) => <Badge key={c} variant="secondary" className="font-mono">{c}</Badge>)}</span>
                  <span className={cn('w-10 text-right font-mono text-sm', result === 'fail' && !running && 'text-destructive')}>
                    {running && i >= 3 ? '' : result === 'pass' ? '1.00' : '0.40'}
                  </span>
                </div>
                {step >= 6 && result === 'fail' && (
                  <p className="mt-1 pl-7 text-xs text-destructive">
                    SAM: the answer said $2.1B; the reference SQL says $1.7B (tolerance 1%). It counted metros under 1M people.
                  </p>
                )}
              </div>
            ))}
          </div>
          {step >= 7 && (
            <p className="text-sm animate-in fade-in">
              <span className="font-medium">Score 92%</span> <span className="text-muted-foreground">· 11 passed · 1 failed · started by dev@nookly.co · each case&apos;s answer, SQL and grades kept</span>
            </p>
          )}
        </div>
      </AdminCard>
    </AdminFrame>
  );
}

function CaseIcon({ state }: { state: 'pass' | 'fail' | 'running' | 'queued' }) {
  if (state === 'pass') return <CircleCheck className="h-4 w-4 shrink-0 text-emerald-600" />;
  if (state === 'fail') return <CircleX className="h-4 w-4 shrink-0 text-destructive" />;
  if (state === 'running') return <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-status-running" />;
  return <Circle className="h-4 w-4 shrink-0 text-input" />;
}
