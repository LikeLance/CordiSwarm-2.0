import type { Role, SessionStatus } from './types';

export type ArchiveTaskStatus = SessionStatus;

export interface ArchiveTeam {
  id: string;
  goal: string;
  projectId?: string;
  status: string;
  roles: Record<Role, string>;
  createdAt: string;
  updatedAt: string;
  intent?: HumanIntent;
}

export interface ArchiveTask {
  id: string;
  teamId: string;
  role: Role;
  title: string;
  status: ArchiveTaskStatus;
  validationRounds: number;
  score?: number;
  result?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ArchiveAttempt {
  id: string;
  teamId: string;
  taskId: string;
  role: Role;
  parentHash?: string;
  action: string;
  summary: string;
  createdAt: string;
}

export interface ArchiveOutcome {
  id: string;
  teamId: string;
  goal: string;
  verdict: 'approved' | 'invalidated' | 'partial';
  score: number;
  summary: string;
  alignment?: IntentAlignment;
  createdAt: string;
}

export interface ExperimentMetrics {
  auc: number;
  ci95: [number, number];
  accuracy: number;
  f1: number;
  n: number;
}

export interface GateResult {
  pass: boolean;
  reasons: string[];
}

export interface PredictionRow {
  sampleId: string;
  pred: number;
  truth: number;
}

export interface ExperimentInput {
  id: string;
  seed: number;
  samples: number;
  iterations: number;
  aucMin: number;
  ciLowerMin: number;
}

export interface ExperimentArtifact {
  id: string;
  directory: string;
  inputPath: string;
  metricsPath: string;
  predictionsPath: string;
  input: ExperimentInput | null;
  metrics: ExperimentMetrics | null;
  gates: GateResult | null;
  predictionCount: number;
  predictionSample: PredictionRow[];
  valid: boolean;
  issues: string[];
}

export interface KnowledgeEntry {
  id: string;
  title: string;
  type: '条目' | '原则' | '配方' | '操作记录' | '文档' | '草稿' | '参考';
  source: string;
  status: string;
  path: string;
  summary?: string;
}

export interface ArchiveFileCheck {
  path: string;
  required: boolean;
  exists: boolean;
  readable: boolean;
  valid: boolean;
  bytes: number;
  issue?: string;
}

export interface ArchiveIntegrity {
  ok: boolean;
  issues: string[];
  files: ArchiveFileCheck[];
  counts: {
    teams: number;
    tasks: number;
    attempts: number;
    events: number;
    outcomes: number;
    experiences: number;
    experiments: number;
    knowledge: number;
  };
}

export interface ArchiveExperience {
  id: string;
  goal: string;
  teamId?: string;
  outcomeId?: string;
  experimentId?: string;
  verdict: ArchiveOutcome['verdict'];
  score: number;
  reflection: string;
  tags: string[];
  createdAt: string;
}

export interface Digest {
  generatedAt: string;
  goals: Array<{
    goal: string;
    outcomes: number;
    approved: number;
    invalidated: number;
    recent: number;
    avgScore: number;
  }>;
}

export interface SwarmArchive {
  generatedAt: string;
  storeDir: string;
  teams: ArchiveTeam[];
  tasks: ArchiveTask[];
  attempts: ArchiveAttempt[];
  events: Array<Record<string, unknown>>;
  outcomes: ArchiveOutcome[];
  experiences: ArchiveExperience[];
  digest: Digest | null;
  lessons: string[];
  knowledge: {
    entryCount: number;
    principles: number;
    recipes: number;
    entries: KnowledgeEntry[];
  };
  experiments: ExperimentArtifact[];
  latest: {
    teamId: string | null;
    outcome: ArchiveOutcome | null;
    experiment: ExperimentArtifact | null;
  };
  integrity: ArchiveIntegrity;
}

export interface IntentCriterion {
  id: string;
  description: string;
  weight: number;
  required: boolean;
  evidenceKey: string;
}

export interface HumanIntent {
  version: 1;
  objective: string;
  criteria: IntentCriterion[];
  constraints: string[];
  evidenceRequirements: string[];
}

export interface IntentFit {
  criterionId: string;
  description: string;
  evidenceKey?: string;
  status: 'aligned' | 'gap' | 'unknown';
  score: number;
  evidence: string;
  gap?: string;
  nextAction: string;
}

export interface IntentAlignment {
  objective: string;
  round: number;
  status: 'aligned' | 'adjusting' | 'blocked';
  score: number;
  requiredAligned: boolean;
  fits: IntentFit[];
  openGaps: string[];
  nextActions: string[];
}
