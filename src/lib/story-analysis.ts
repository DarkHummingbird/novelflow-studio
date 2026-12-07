export interface StoryCharacter {
  name: string;
  role: string;
  state: string;
  goal?: string;
  boundaries?: string;
  known?: string;
  unknown?: string;
}

export interface StoryAnalysis {
  mainPlot: string;
  characters: StoryCharacter[];
  conflict: string;
  currentScene: string;
  pointOfView: string;
  style: string;
  openThreads: string[];
  openingBeat: string;
  partPlan: string[];
  directions?: string[];
  confirmedFacts?: string[];
  uncertainties?: string[];
  styleDetails?: string;
}

export interface StoryState {
  events: string[];
  characterChanges: string[];
  characterStates: string[];
  confirmedFacts: string[];
  uncertainties: string[];
  resolvedThreads: string[];
  openThreads: string[];
  currentScene: string;
  pendingExcerpts: string[];
}
