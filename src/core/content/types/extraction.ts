import type { HeadingInfo, SemanticInfo } from '../extractors/markdownConverter';

export interface ExtractionResult {
  provenance?: import('../../security/provenance').Provenance;
  title?: string;
  textContent: string;
  markdownContent: string; // 🆕 Structured content for semantic chunking
  excerpt?: string;
  sectionPaths: string[];
  textHeadings?: HeadingInfo[]; // Positions in textContent, independent of Markdown formatting
  semanticInfo?: SemanticInfo; // 🆕 Extracted structure for advanced chunking
  byline?: string;
  lang?: string;
  extractionMethod: 'readability' | 'cheerio' | 'browser' | 'raw';
  renderedHtml?: string;
  browserSettled?: boolean;
  note?: string;
}

export interface ReadabilityConfig {
  charThreshold: number;
  classesToPreserve: string[];
}

export interface ExtractorOptions {
  url: string;
  correlationId?: string;
}
