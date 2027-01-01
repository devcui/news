import path from 'node:path';
import {
  LEXICON_REL_DIR,
  loadLexiconEntries,
  maskLexiconHits,
  scanReportForLexicon,
} from '../../../scripts/lib/sensitive-lexicon.mjs';
import { CHANNEL, readJsonFile } from './common.mjs';

export const MEDICAL_POLICY_REL_PATH = `pipelines/${CHANNEL}/config/policy.json`;
export const MEDICAL_REVIEW_SCOPE = 'politics';
const MEDICAL_LEXICON_OPTIONS = Object.freeze({ chineseWordBoundary: true });

export function scanMedicalLexicon(text, entries, options = {}) {
  return scanReportForLexicon(text, entries, { ...MEDICAL_LEXICON_OPTIONS, ...options });
}

export function maskMedicalLexicon(value, entries, placeholder) {
  return maskLexiconHits(value, entries, placeholder, MEDICAL_LEXICON_OPTIONS);
}

export async function loadMedicalPolicy(root) {
  const policy = await readJsonFile(path.join(root, MEDICAL_POLICY_REL_PATH));
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new Error('医学审计策略必须是 JSON 对象。');
  }
  if (policy.reviewScope !== MEDICAL_REVIEW_SCOPE) {
    throw new Error(`医学审计策略的 reviewScope 必须是 ${MEDICAL_REVIEW_SCOPE}。`);
  }
  const files = policy.lexiconFiles;
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('医学审计策略缺少 lexiconFiles 列表。');
  }
  if (files.some((file) => typeof file !== 'string' || !file.endsWith('.txt') || path.basename(file) !== file)) {
    throw new Error('医学审计策略的 lexiconFiles 只能包含 Vocabulary 下的 .txt 文件名。');
  }
  if (new Set(files).size !== files.length) {
    throw new Error('医学审计策略的 lexiconFiles 有重复项。');
  }
  return policy;
}

export async function loadMedicalLexicon(root) {
  const policy = await loadMedicalPolicy(root);
  const lexicon = await loadLexiconEntries(path.join(root, LEXICON_REL_DIR), policy.lexiconFiles);
  return { ...lexicon, policy };
}
