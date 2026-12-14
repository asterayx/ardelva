export type KnowledgeAnswer = {
  previous?: string; answer: string; methods: string[]; partial: boolean;
  sources: {space: string; room: string; id: string; rev: number; title: string; part: number}[];
};
export type KnowledgeTurn = {
  id: string; session: string; created: number; question: string;
  scope: string; rooms: string[]; result?: KnowledgeAnswer;
  state: "pending" | "complete" | "interrupted";
};
export type KnowledgeContext = {
  scope: string; sources: KnowledgeAnswer["sources"];
  turns: {round: number; question: string; answer: string}[];
};

