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
    if (res.notModified) {
      if (!existing || !eligibleRecord(key, existing.content_hash))
        throw new ControlError('disclosure_denied');
      scope().budget.charge('textBytes', textBytes(existing.title) + textBytes(existing.metadata));
      await upsertDocument(
        {
          url,
          title: existing?.title,
          etag: existing?.etag,
          last_modified: existing?.last_modified,
          last_crawled: nowIso,
          content_hash: existing?.content_hash,
          metadata: existing?.metadata ?? null,
        },
        { correlationId: cid }
      );
      return {
        url,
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

    if (flows().retain) {
      await upsertDocument(
        {
          url,
          title: existing?.title,
          etag: res.etag ?? existing?.etag,
          last_modified: res.lastModified ?? existing?.last_modified,
          last_crawled: nowIso,
          content_hash: contentHash,
          metadata: null,
        },
        { correlationId: cid }
      );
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
    };
  });
}
