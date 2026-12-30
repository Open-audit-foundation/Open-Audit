/**
 * useEventSearch — React hook that manages the EventSearchClient worker
 * lifecycle and provides debounced search over the live event feed.
 *
 * Features:
 * - Lazily instantiates the Web Worker on first use
 * - Debounces search queries (300ms default)
 * - Incrementally updates the index as new events arrive
 * - Re-runs the active query when the index changes
 * - Properly terminates the worker on unmount
 *
 * Fallback: if the worker cannot be created or crashes (no Web Worker support,
 * blocked by CSP, script fails to load), search runs synchronously on the main
 * thread. It requires every query word to appear in the event text, and does
 * not rank results like the worker does. `isFallback` is set so the UI can say
 * so.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { EventSearchClient } from "../workers/eventSearchClient";
import type { TranslatedEvent } from "../translator/types";

export interface UseEventSearchOptions {
  /** Debounce delay in milliseconds. Default: 300 */
  debounceMs?: number;
  /** Maximum search results. Default: 50 */
  defaultLimit?: number;
}

type SearchHits = Array<{ id: string; score: number }>;
type SearchOptions = { contractId?: string; limit?: number };

export interface UseEventSearchResult {
  /** Search results matching the current query. */
  results: SearchHits;
  /** Query that produced `results`, or null when there are none to apply. */
  resultsQuery: string | null;
  /** Whether a search is currently in progress. */
  isSearching: boolean;
  /** Whether the search index is built and ready. */
  isIndexed: boolean;
  /** Error message if the search worker failed. */
  error: string | null;
  /** Whether the search is running on the main thread (no Web Worker). */
  isFallback: boolean;
  /** Execute a search query. Results arrive asynchronously. */
  search: (query: string, opts?: SearchOptions) => void;
  /** Clear current search results. */
  clearResults: () => void;
  /** Build or rebuild the search index from the given events. */
  buildIndex: (events: TranslatedEvent[]) => void;
  /** Incrementally add new events to the index. */
  addEvents: (events: TranslatedEvent[]) => void;
  /** Remove events from the index by ID. */
  removeEvents: (eventIds: string[]) => void;
}

function computeEventsHash(events: TranslatedEvent[]): string {
  if (events.length === 0) return "empty";
  const first = events[0]?.raw.id ?? "";
  const last = events[events.length - 1]?.raw.id ?? "";
  return `${first}:${last}:${events.length}`;
}

/**
 * Main-thread search used when the Web Worker is unavailable.
 * Every word of the query must appear somewhere in the event's text.
 */
function syncSearch(
  events: TranslatedEvent[],
  query: string,
  opts: SearchOptions
): SearchHits {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const results: SearchHits = [];

  for (const event of events) {
    const { id, contractId, topics, ledger } = event.raw;
    if (opts.contractId && contractId !== opts.contractId) continue;

    const text = [id, contractId, event.eventType, event.description, ...(topics ?? []), ledger]
      .join(" ")
      .toLowerCase();

    if (terms.every((term) => text.includes(term))) {
      results.push({ id, score: terms.length });
    }
  }

  return results.slice(0, opts.limit);
}

export function useEventSearch(
  options: UseEventSearchOptions = {}
): UseEventSearchResult {
  const { debounceMs = 300, defaultLimit = 50 } = options;

  const [results, setResults] = useState<SearchHits>([]);
  const [resultsQuery, setResultsQuery] = useState<string | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [isIndexed, setIsIndexed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isFallback, setIsFallback] = useState(false);

  const clientRef = useRef<EventSearchClient | null>(null);
  const fallbackEventsRef = useRef<TranslatedEvent[]>([]);
  const fallbackRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  // The query currently being shown. A new object per query, so late responses
  // for a superseded or cleared query can be recognised and dropped.
  const activeSearchRef = useRef<{ query: string; opts?: SearchOptions } | null>(null);

  const cancelDebounce = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  // Cleanup on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelDebounce();
      clientRef.current?.destroy();
      clientRef.current = null;
    };
  }, [cancelDebounce]);

  const runSearch = useCallback(() => {
    const active = activeSearchRef.current;
    if (!active) return;
    const opts = { limit: defaultLimit, ...active.opts };

    const apply = (hits: SearchHits) => {
      if (!mountedRef.current || activeSearchRef.current !== active) return;
      setResults(hits);
      setResultsQuery(active.query);
      setIsSearching(false);
      setError(null);
    };

    const client = clientRef.current;
    if (fallbackRef.current || !client) {
      apply(syncSearch(fallbackEventsRef.current, active.query, opts));
      return;
    }

    client
      .search(active.query, opts)
      .then(apply)
      .catch((err) => {
        // After a worker failure the fallback takes over; nothing to report.
        if (!mountedRef.current || fallbackRef.current) return;
        if (activeSearchRef.current !== active) return;
        setError(err instanceof Error ? err.message : "Search failed");
        setIsSearching(false);
      });
  }, [defaultLimit]);

  /** Refreshes the results on screen after the index changed. */
  const refreshResults = useCallback(() => {
    // A pending debounce will search the updated index anyway.
    if (!debounceTimerRef.current) runSearch();
  }, [runSearch]);

  const enterFallback = useCallback(() => {
    console.warn(
      "[useEventSearch] Web Worker unavailable, falling back to main-thread search"
    );
    fallbackRef.current = true;
    if (!mountedRef.current) return;
    setIsFallback(true);
    setIsIndexed(true);
    setError(null);
    refreshResults();
  }, [refreshResults]);

  const ensureClient = useCallback(() => {
    if (!clientRef.current && !fallbackRef.current) {
      clientRef.current = new EventSearchClient({ onWorkerError: enterFallback });
    }
    return fallbackRef.current ? null : clientRef.current;
  }, [enterFallback]);

  const buildIndex = useCallback(
    (events: TranslatedEvent[]) => {
      // Kept up to date even in worker mode, in case the worker dies later.
      fallbackEventsRef.current = events;
      const client = ensureClient();
      if (!client) return;

      client
        .buildIndex(events, computeEventsHash(events))
        .then(() => {
          if (mountedRef.current) {
            setIsIndexed(true);
            setError(null);
          }
        })
        .catch((err) => {
          if (mountedRef.current && !fallbackRef.current) {
            setError(err instanceof Error ? err.message : "Failed to build index");
          }
        });
    },
    [ensureClient]
  );

  // The worker handles messages in order, so updates sent while the initial
  // build is still in flight are applied after it — no need to wait for it.
  const addEvents = useCallback(
    (events: TranslatedEvent[]) => {
      fallbackEventsRef.current = [...fallbackEventsRef.current, ...events];
      const client = ensureClient();
      if (!client) {
        refreshResults();
        return;
      }

      client
        .addEvents(events)
        .then(refreshResults)
        .catch((err) => {
          if (mountedRef.current && !fallbackRef.current) {
            console.error("[useEventSearch] Failed to add events:", err);
          }
        });
    },
    [ensureClient, refreshResults]
  );

  const removeEvents = useCallback(
    (eventIds: string[]) => {
      const idSet = new Set(eventIds);
      fallbackEventsRef.current = fallbackEventsRef.current.filter(
        (e) => !idSet.has(e.raw.id)
      );
      const client = ensureClient();
      if (!client) {
        refreshResults();
        return;
      }

      client
        .removeEvents(eventIds)
        .then(refreshResults)
        .catch((err) => {
          if (mountedRef.current && !fallbackRef.current) {
            console.error("[useEventSearch] Failed to remove events:", err);
          }
        });
    },
    [ensureClient, refreshResults]
  );

  const clearResults = useCallback(() => {
    cancelDebounce();
    activeSearchRef.current = null;
    setResults([]);
    setResultsQuery(null);
    setIsSearching(false);
  }, [cancelDebounce]);

  const search = useCallback(
    (query: string, opts?: SearchOptions) => {
      if (!query.trim()) {
        clearResults();
        return;
      }

      cancelDebounce();
      ensureClient();
      setIsSearching(true);

      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        activeSearchRef.current = { query, opts };
        runSearch();
      }, debounceMs);
    },
    [ensureClient, cancelDebounce, clearResults, runSearch, debounceMs]
  );

  return {
    results,
    resultsQuery,
    isSearching,
    isIndexed,
    error,
    isFallback,
    search,
    clearResults,
    buildIndex,
    addEvents,
    removeEvents,
  };
}
