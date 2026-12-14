import { decide, type Provenance } from '../security/provenance';
import { checkDocument } from '../security/persistence';
import { admitRecord, eligibleRecord, hasDecision, flows } from '../security/policy';
import { textBytes } from './textBytes';
import { withPage, checkDeadline, scope } from '../security/budget';
import { ControlError } from '../errors';
import { fetchUrl } from './httpContentFetcher';
import { sha256Hex } from '../../utils/contentHash';
import { normalizeUrl } from '../../utils/urlValidator';
import { getDocument, upsertDocument } from '../vector/store/duckdbVectorStore';
import { generateCorrelationId } from '../../utils/logger';

export interface PersistResult {
  provenance?: Provenance;
  url: string;
  statusCode: number;
  notModified: boolean;
  etag?: string;
  lastModified?: string;
  bodyText?: string;
  contentHash?: string;
}
export async function fetchAndPersistDocument(
  inputUrl: string,
  correlationId?: string
): Promise<PersistResult> {
  return withPage(async token => {
    const url = normalizeUrl(inputUrl);
    checkDocument(url);
    const cid = correlationId ?? generateCorrelationId();
    const key = 'http:' + url;
    const stored = hasDecision(key) ? await getDocument(url, { correlationId: cid }) : null;
    const existing = eligibleRecord(key, stored?.content_hash) ? stored : null;

    const res = await fetchUrl(
      url,
      {
        etag: existing?.etag,
        lastModified: existing?.last_modified,
      },
      token
    );

    const nowIso = new Date().toISOString();

    checkDeadline();
    checkDocument(url);
    if (res.notModified) {
      if (!existing || !eligibleRecord(key, existing.content_hash))
        throw new ControlError('disclosure_denied');
      scope().budget.charge('textBytes', textBytes(existing.title) + textBytes(existing.metadata));
      await upsertDocument(
        {
          url,
          provenance: existing.provenance,
          title: existing?.title,
          etag: existing?.etag,
          last_modified: existing?.last_modified,
          last_crawled: nowIso,
          content_hash: existing?.content_hash,
          metadata: existing?.metadata ?? null,
        },
        { correlationId: cid }
      );
      checkDocument(url);
      return {
        url,
        provenance: existing.provenance,
        statusCode: res.statusCode,
        notModified: true,
        etag: existing?.etag,
        lastModified: existing?.last_modified ?? undefined,
        contentHash: existing?.content_hash ?? undefined,
      };
    }

    const bodyText = res.bodyText;
    scope().budget.charge('textBytes', textBytes(bodyText) + textBytes(existing?.title));
    const contentHash = sha256Hex(bodyText);

    const provenance = decide(contentHash);
    if (flows().retain) {
      await upsertDocument(
        {
          url,
          provenance,
          title: existing?.title,
          etag: res.etag ?? existing?.etag,
          last_modified: res.lastModified ?? existing?.last_modified,
          last_crawled: nowIso,
          content_hash: contentHash,
          metadata: null,
        },
        { correlationId: cid }
      );
      checkDocument(url);
      admitRecord(key, contentHash);
    }

    return {
      url,
      statusCode: res.statusCode,
      notModified: false,
      etag: res.etag,
      lastModified: res.lastModified,
      bodyText,
      contentHash,
      provenance,
    };
  });
}
