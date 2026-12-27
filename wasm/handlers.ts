import { fittingPrefix, partialDetail, registryBytes, utf8Bytes } from "./lib/budget.ts";
import type { StopReason } from "./lib/budget.ts";
import { normalizeDetail, normalizePubmed, normalizeStudy } from "./lib/normalize.ts";
import type {
  ClinicalTrialRecord,
  CtSearchResponse,
  CtStudy,
  CtVersionResponse,
  PublicationRecord,
  PubmedResponse,
  TrialDetailRecord,
} from "./lib/model.ts";

/** What the host hands a function beside its input: the realm's own APIs, under `gateway`. */
export interface TrialContext {
  gateway: TrialGateway;
}

interface TrialGateway {
  clinicalTrials: {
    getVersion(args: Record<string, never>): Promise<CtVersionResponse>;
    searchStudies(args: {
      "query.cond"?: string;
      "query.term"?: string;
      "filter.ids"?: string;
      pageSize: number;
      sort?: string;
      countTotal?: boolean;
      fields?: string;
      pageToken?: string;
    }): Promise<CtSearchResponse>;
  };
  pubmed: {
    summarizePubmed(args: { db: string; id: string; retmode: string; tool: string; email: string }): Promise<PubmedResponse>;
  };
}

// Defaults only: both are overridable per call. Together they ask for up to 2,000 trials, more than one
// result can hold, so in practice the limits below decide where a broad search stops.
const DEFAULT_MAX_PAGES = 20;
const DEFAULT_PAGE_SIZE = 100;

// The host refuses a result over 1 MiB (1,048,576 bytes) and stops a call after 90 seconds, and either
// one loses every trial already read. So a search stops itself first and says what it left out.
//
// The runtime's clock stands still during a call (Date.now() keeps the time the call started), so time
// can't be measured. What takes the time is text: about 10 seconds per MB of registry records read and
// 35 per MB of result, measured on a busy machine. So the time limit is a limit on what is read.
/** UTF-8 bytes one call's whole result may take, across all its queries. */
const RESULT_BYTES = 950_000;
/** Bytes of registry records one call may read, across all its queries, as registryBytes estimates them. */
const READ_BYTES = 3_000_000;
/** Registry requests one call may make, across all its queries: the host refuses a call's 257th, and the
 *  version takes one. */
const REQUESTS = 250;
/** Trials per registry request. Small, because the limits are only checked between requests. */
const LARGEST_PAGE = 100;
/** Trials the first requests of all queries ask for together, so that every query gets its turn. */
const FIRST_PAGES = 150;

/** The registry's own order is arbitrary. This one makes a partial answer the newest part of the whole. */
const NEWEST_UPDATED_FIRST = "LastUpdatePostDate:desc";

const LANDSCAPE_FIELDS = [
  "NCTId", "BriefTitle", "OfficialTitle", "OverallStatus", "WhyStopped",
  "StartDate", "PrimaryCompletionDate", "CompletionDate", "StudyFirstPostDate",
  "LastUpdatePostDate", "LeadSponsorName", "LeadSponsorClass", "CollaboratorName",
  "Condition", "Keyword", "StudyType", "Phase", "EnrollmentCount",
  "InterventionName", "InterventionType", "LocationCountry", "HasResults",
  // Eligibility: who a trial is actually FOR. Without these, "trials open to older adults" or
  // "women only" cannot be answered at any layer, however the question is phrased.
  "Sex", "MinimumAge", "MaximumAge", "StdAge", "HealthyVolunteers",
  // The entities a trial names: where it runs and who runs it. Both are shared across trials, which
  // is what turns a fetch tree into a graph.
  "LocationFacility", "OverallOfficialName", "OverallOfficialAffiliation",
].join(",");

export interface TrialCoverageRecord {
  coverageId: string;
  scopeQuery: string;
  /** The Essie expression applied AT the registry, when the query had something pushable. Recorded
   *  because a filtered count is not a total: without it, "113 trials" reads as the whole landscape. */
  sourceFilters?: string;
  source: string;
  /** PARTIAL_PAGE_CAP: stopped at the caller's own maxPages. PARTIAL_LIMIT: stopped at what one call can
   *  return, by size or by time. `detail` says which, and how many trials are missing. */
  state: "COMPLETE" | "PARTIAL_PAGE_CAP" | "PARTIAL_LIMIT";
  detail: string;
  sourceTotal?: number;
  recordsFetched: number;
  pagesFetched: number;
  dataTimestamp?: string;
  retrievedAt: string;
}

export interface TrialSearchRunRecord {
  runId: string;
  scopeQuery: string;
  source: string;
  dataTimestamp?: string;
  retrievedAt: string;
  sourceTotal?: number;
  recordsFetched: number;
  pagesFetched: number;
  capped: boolean;
  trials: ClinicalTrialRecord[];
  coverage: TrialCoverageRecord[];
}

/**
 * Search ClinicalTrials.gov for each disease query, paging without mirroring the
 * registry. Trials come most recently updated first. A search too broad for one call returns
 * the trials that fit and says in `coverage` how many it left out. Each query may use an even share of
 * the limits still left, so one broad query cannot leave the next with nothing. A source error
 * throws: callers receive an explicit producer failure, never a misleading empty answer.
 */
export async function searchByDisease(
  args: { queries: string[]; pageSize?: number; maxPages?: number; sourceFilters?: string },
  ctx: TrialContext,
): Promise<TrialSearchRunRecord[]> {
  const api = ctx.gateway.clinicalTrials;
  // Filters the engine could push to the registry, already rendered as one Essie expression by the
  // producer's declared rules. Empty when the query carried nothing pushable — in which case the fetch
  // is deliberately wide and the narrowing happens graph-side, so only the cost differs, unless the wide
  // fetch meets the limits above and comes back partial. An unresolved placeholder means no substitution happened; treat it as absent rather
  // than sending it to the registry as a literal search term.
  const sourceFilters = (args.sourceFilters ?? "").includes("{filters}") ? "" : (args.sourceFilters ?? "").trim();
  const queries = [...new Set(args.queries.map((q) => q.trim()).filter(Boolean))];
  // The caller's pageSize and maxPages say how many trials to read, up to what the source accepts per
  // page. The requests themselves are kept small.
  const askedSize = Math.min(Math.max(Number(args.pageSize) || DEFAULT_PAGE_SIZE, 1), 1000);
  const askedPages = Math.max(Number(args.maxPages) || DEFAULT_MAX_PAGES, 1);
  const pageSize = Math.min(askedSize, LARGEST_PAGE, Math.ceil(FIRST_PAGES / Math.max(queries.length, 1)));
  const maxPages = Math.ceil((askedSize * askedPages) / pageSize);
  const version = await api.getVersion({});
  const retrievedAt = new Date().toISOString();
  const runs: TrialSearchRunRecord[] = [];
  let resultLeft = RESULT_BYTES;
  let readLeft = READ_BYTES;
  let requestsLeft = REQUESTS;

  for (const [index, query] of queries.entries()) {
    const queriesLeft = queries.length - index;
    const resultShare = Math.floor(resultLeft / queriesLeft);
    const readShare = Math.floor(readLeft / queriesLeft);
    const requestShare = Math.floor(requestsLeft / queriesLeft);
    // What the run and its coverage take beside the trials: the query is in there four times, twice
    // percent-encoded, and the filters once.
    const roomForTrials = resultShare - (1_500 + 10 * utf8Bytes(query) + 2 * utf8Bytes(sourceFilters));

    const trials: ClinicalTrialRecord[] = [];
    let pageToken: string | undefined;
    let totalCount: number | undefined;
    let pages = 0;
    let room = roomForTrials;
    let read = 0;
    let largestRead = 0;
    let stopped: StopReason | undefined;
    do {
      // Near the end of the room, ask only for as many trials as are likely to fit.
      const likelyToFit = trials.length ? Math.floor((room * trials.length) / (roomForTrials - room)) : pageSize;
      // A first page is read even when it may pass this query's share, but not the call's.
      if (pages === 0 ? readLeft <= 0 : read + largestRead > readShare || pages >= requestShare) stopped = "time";
      else if (pages >= maxPages) stopped = "pages";
      else if (likelyToFit < 1) stopped = "size";
      if (stopped) break;
      const response = await api.searchStudies({
        "query.cond": query,
        ...(sourceFilters ? { "query.term": sourceFilters } : {}),
        pageSize: Math.min(pageSize, likelyToFit),
        sort: NEWEST_UPDATED_FIRST,
        countTotal: pages === 0,
        fields: LANDSCAPE_FIELDS,
        ...(pageToken ? { pageToken } : {}),
      });
      if (pages === 0) totalCount = response.totalCount;
      const studies = response.studies ?? [];
      const page = studies.flatMap((s) => {
        const normalized = normalizeStudy(s);
        return normalized ? [normalized] : [];
      });
      const fitting = fittingPrefix(page, room);
      trials.push(...fitting.records);
      room -= fitting.bytes;
      if (fitting.records.length < page.length) stopped = "size";
      const pageRead = registryBytes(studies);
      read += pageRead;
      largestRead = Math.max(largestRead, pageRead);
      pageToken = response.nextPageToken;
      pages += 1;
      // The registry gives a token after a last page that is exactly full, so its total ends the search too.
    } while (pageToken && !stopped && trials.length < (totalCount ?? Infinity));
    resultLeft -= resultShare - room;
    readLeft -= read;
    requestsLeft -= pages;

    const capped = !!stopped;
    const runId = `clinicaltrials.gov:${encodeURIComponent(query)}:${version.dataTimestamp ?? retrievedAt}`;
    const coverage: TrialCoverageRecord = {
      coverageId: `${runId}:coverage`,
      scopeQuery: query,
      sourceFilters: sourceFilters || undefined,
      source: "ClinicalTrials.gov",
      state: !stopped ? "COMPLETE" : stopped === "pages" ? "PARTIAL_PAGE_CAP" : "PARTIAL_LIMIT",
      detail: stopped
        ? partialDetail(stopped, trials.length, totalCount)
        : `Fetched every page returned for this query (${trials.length} records).`,
      sourceTotal: totalCount,
      recordsFetched: trials.length,
      pagesFetched: pages,
      dataTimestamp: version.dataTimestamp,
      retrievedAt,
    };
    runs.push({
      runId,
      scopeQuery: query,
      source: "ClinicalTrials.gov",
      dataTimestamp: version.dataTimestamp,
      retrievedAt,
      sourceTotal: totalCount,
      recordsFetched: trials.length,
      pagesFetched: pages,
      capped,
      trials,
      coverage: [coverage],
    });
  }
  return runs;
}

/* How many NCT ids go into one `filter.ids` request. The registry pages at 1000, so a chunk of this
 * size always fits on one page; it is kept well under that so the query string stays short. The
 * producer's maxKeysPerCall matches it, so the engine never hands over more than one chunk. */
const DETAIL_IDS_PER_CALL = 100;

/** Fetch current protocol detail for selected NCT ids: one registry search by id per chunk of ids. */
export async function detailsByNctIds(
  args: { nctIds: string[] },
  ctx: TrialContext,
): Promise<TrialDetailRecord[]> {
  const api = ctx.gateway.clinicalTrials;
  const ids = [...new Set(args.nctIds.map((id) => id.trim().toUpperCase()).filter(Boolean))];
  /* `filter.ids` returns the same full record `/studies/{nctId}` does, so twenty trials cost one
   * call rather than twenty. An id the registry does not hold is simply absent from the page. */
  const studies: CtStudy[] = [];
  for (let i = 0; i < ids.length; i += DETAIL_IDS_PER_CALL) {
    const chunk = ids.slice(i, i + DETAIL_IDS_PER_CALL);
    const response = await api.searchStudies({ "filter.ids": chunk.join(","), pageSize: 1000 });
    studies.push(...(response.studies ?? []));
  }
  return studies.flatMap((s) => {
    const detail = normalizeDetail(s);
    return detail ? [detail] : [];
  });
}

/** Resolve many registry PMIDs through one NCBI ESummary request (max 200 per call). */
export async function publicationsByPmid(
  args: { pmids: string[] },
  ctx: TrialContext,
): Promise<PublicationRecord[]> {
  const ids = [...new Set(args.pmids.map((id) => id.trim()).filter(Boolean))].slice(0, 200);
  if (ids.length === 0) return [];
  const response = await ctx.gateway.pubmed.summarizePubmed({
    db: "pubmed",
    id: ids.join(","),
    retmode: "json",
    tool: "trialchronicle",
    email: "assistant@embabel.com",
  });
  return normalizePubmed(response);
}
