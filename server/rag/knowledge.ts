import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { splitKnowledge, KNOWLEDGE_SOURCE, type KnowledgeChunk } from '../../src/agent/ruleIndex.ts'
export * from '../../src/agent/ruleIndex.ts'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export async function loadKnowledge(root = defaultRoot): Promise<KnowledgeChunk[]> {
  return splitKnowledge(await readFile(resolve(root, KNOWLEDGE_SOURCE), 'utf8'))
}
