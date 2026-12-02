// Shared AI list for the normal arena and 1-vs-many page.
for (const n of ['chaser', 'chatgpt', 'claude', 'gemini', 'deepseek', 'doubao', 'grok', 'qwen', 'sonnet', 'fable', 'fablev2'])
    document.write(`<script src="ai/${n}.js" onerror="this.remove()"><\/script>`);
