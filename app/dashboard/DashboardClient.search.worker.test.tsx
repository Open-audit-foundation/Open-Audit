/**
 * Dashboard search against the real worker code, running in a real thread.
 *
 * The test environment has no Web Worker, so `Worker` is backed by a Node
 * worker thread that runs the transpiled `eventSearch.worker.ts`. The
 * component, hook, client and message protocol are all the real ones.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { Worker as NodeWorker } from "node:worker_threads";
import { StrictMode } from "react";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { RawEvent, TranslatedEvent } from "@/lib/translator/types";
import { DashboardClient } from "./DashboardClient";

let liveFeedOnEvent: (event: TranslatedEvent) => void;

vi.mock("@/lib/hooks/useLiveFeed", () => ({
  useLiveFeed: (onEvent: (event: TranslatedEvent) => void) => {
    liveFeedOnEvent = onEvent;
    return { isLive: true, isPaused: false, newEventIds: new Set<string>() };
  },
}));
vi.mock("@/lib/hooks/useLanguage", () => ({
  useLanguage: () => ({ language: "en", setLanguage: vi.fn() }),
}));
vi.mock("@/lib/hooks/useNetwork", () => ({
  useNetwork: () => ({ network: "testnet", setNetwork: vi.fn() }),
}));
vi.mock("@/lib/hooks/useDashboardPrefs", () => ({
  useDashboardPrefs: () => ({
    prefs: {
      favorites: [],
      columns: { status: true, time: true, description: true, contract: true, actions: true },
      density: "comfortable",
    },
    ready: true,
    update: vi.fn(),
    toggleColumn: vi.fn(),
    toggleFavorite: vi.fn(),
  }),
}));
vi.mock("@/lib/hooks/useEventFilters", () => ({
  useEventFilters: () => ({
    filters: {},
    rawParams: { contractId: "", eventType: "", minAmount: "", startLedger: "", endLedger: "" },
    setFilters: vi.fn(),
    clearAll: vi.fn(),
  }),
}));

const workerScript =
  `const { parentPort } = require("node:worker_threads");
   const exports = {};
   const self = { postMessage: (m) => parentPort.postMessage(m) };
   parentPort.on("message", (data) => self.onmessage({ data }));\n` +
  ts.transpileModule(
    readFileSync(path.resolve(process.cwd(), "lib/workers/eventSearch.worker.ts"), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText;

let workers: ThreadWorker[] = [];

class ThreadWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  sent: Array<{ type: string }> = [];
  terminated = false;
  private thread = new NodeWorker(workerScript, { eval: true });

  constructor() {
    this.thread.on("message", (data) => act(() => this.onmessage?.({ data })));
    workers.push(this);
  }
  postMessage(message: { type: string }) {
    this.sent.push(message);
    this.thread.postMessage(message);
  }
  terminate() {
    this.terminated = true;
    void this.thread.terminate();
  }
}

const sentTypes = () => workers.flatMap((w) => w.sent.map((m) => m.type));

function rawEvent(id: string): RawEvent {
  return {
    id,
    contractId: "CONTRACT_A",
    topics: ["0x00"],
    data: "0x00",
    ledger: 1,
    timestamp: 1_767_225_600,
    txHash: `tx_${id}`,
  };
}

function liveEvent(id: string, description: string): TranslatedEvent {
  return {
    raw: rawEvent(id),
    status: "translated",
    eventType: "Transfer",
    description,
    blueprintName: null,
    schemaVersion: null,
  };
}

const initialEvents = [rawEvent("alpha-1"), rawEvent("bravo-2")];
const dashboard = <DashboardClient initialEvents={initialEvents} usingMockData={false} />;

const type = (value: string) =>
  fireEvent.change(screen.getByLabelText("Full-text event search"), { target: { value } });

/** Ids of the event rows currently in the feed. */
const rows = () =>
  screen
    .queryAllByLabelText(/^View event details for event /)
    .map((el) => el.getAttribute("aria-label")!.split(" ").pop());

beforeEach(() => {
  workers = [];
  vi.stubGlobal("Worker", ThreadWorker);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("dashboard search with a real worker", () => {
  it("debounces, then filters the feed to the worker's matches", async () => {
    render(dashboard);

    for (const value of ["b", "br", "bra", "brav", "bravo"]) type(value);
    expect(sentTypes()).not.toContain("SEARCH");

    await waitFor(() => expect(rows()).toEqual(["bravo-2"]));
    expect(sentTypes().filter((t) => t === "SEARCH")).toHaveLength(1);
  });

  it("shows no rows when nothing matches, and all rows once cleared", async () => {
    render(dashboard);

    type("zzzz");
    await waitFor(() => expect(rows()).toEqual([]));

    type("");
    expect(rows()).toHaveLength(2);
  });

  it("matches a partly typed word regardless of case", async () => {
    render(dashboard);
    act(() => liveFeedOnEvent(liveEvent("live-1", "Swapped Tokens")));

    type("swapp");

    await waitFor(() => expect(rows()).toEqual(["live-1"]));
  });

  it("updates an active search as events stream in, without rebuilding", async () => {
    render(dashboard);
    type("minted");
    await waitFor(() => expect(rows()).toEqual([]));

    act(() => liveFeedOnEvent(liveEvent("live-1", "Minted 5 tokens")));

    await waitFor(() => expect(rows()).toEqual(["live-1"]));
    expect(sentTypes().filter((t) => t === "BUILD_INDEX")).toHaveLength(1);
    expect(sentTypes().filter((t) => t === "ADD_EVENTS")).toHaveLength(1);
  });

  it("works under Strict Mode and leaves no worker running after unmount", async () => {
    const { unmount } = render(<StrictMode>{dashboard}</StrictMode>);

    type("bravo");
    await waitFor(() => expect(rows()).toEqual(["bravo-2"]));

    unmount();
    expect(workers.length).toBeGreaterThan(0);
    expect(workers.every((w) => w.terminated)).toBe(true);
  });

  it("falls back to the main thread without Web Worker support", async () => {
    vi.stubGlobal("Worker", undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    render(dashboard);

    type("bravo");

    await waitFor(() => expect(rows()).toEqual(["bravo-2"]));
    expect(screen.getByText(/Running search on main thread/)).toBeTruthy();
  });

  it("falls back to the main thread if the worker fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(dashboard);

    act(() => workers[0].onerror?.({ message: "failed to load" }));
    type("bravo");

    await waitFor(() => expect(rows()).toEqual(["bravo-2"]));
    expect(workers[0].terminated).toBe(true);
  });
});
