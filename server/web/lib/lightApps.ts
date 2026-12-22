import { create } from "zustand";
import type { Binding } from "../../src/apps/types";
import { auth } from "./api";

export interface Question { conv: string; id: string; text: string; selected: boolean }
export type AppStart = { kind: "chat"; questions: Question[] }
  | { kind: "table"; binding: Binding; viewName: string }
  | { kind: "journal"; day: string; noteId: string; questions?: Question[] }
  | { kind: "library"; id?:string };

export const canMakeApp = () => !auth.localLibrary && !auth.demoReader;
export const useAppStart = create<{ start?: AppStart }>(() => ({}));
export function openApps(start: AppStart = {kind:"library"}) {
  if (canMakeApp()) useAppStart.setState({ start });
}
