/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Original Author: ch126
 * Douyin: 20989472016
 * https://github.com/ch126/llm-tank-arena
 *
 * Additional attribution terms under GPL-3.0
 * Section 7(b): see ADDITIONAL_TERMS.md.
 */
// Shared AI list for the normal arena and 1-vs-many page.
for (const n of ['chaser', 'chatgpt', 'claude', 'gemini', 'deepseek', 'doubao', 'grok', 'qwen', 'sonnet', 'fable', 'fablev2'])
    document.write(`<script src="ai/${n}.js" onerror="this.remove()"><\/script>`);
