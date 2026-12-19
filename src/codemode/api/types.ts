import type { Session } from "../../ha/session";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Rec = Record<string, any>;

export interface ApiFn {
  signature: string;
  doc: string;
  /** True when the call changes Home Assistant. */
  write: boolean;
  readGuard?: (session: Session, ...args: any[]) => void | Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (session: Session, ...args: any[]) => Promise<unknown>;
}

export interface ApiNamespace {
  summary: string;
  fns: Record<string, ApiFn>;
}

export function api(
  signature: string,
  doc: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (session: Session, ...args: any[]) => Promise<unknown>,
  write = false,
  readGuard?: ApiFn["readGuard"],
): ApiFn {
  return { signature, doc, write, run, ...(readGuard ? { readGuard } : {}) };
}
