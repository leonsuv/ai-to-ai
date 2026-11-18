// Provider interface: { id, listModels(), stream({ model, system, messages, signal }) -> async generator of text chunks }
const BASE = 'https://openrouter.ai/api/v1';

function headers() {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY fehlt (in .env oder Umgebung setzen)');
  return {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    'X-Title': 'ai-to-ai',
  };
}

export default {
  id: 'openrouter',
  label: 'OpenRouter',

  async listModels() {
    const res = await fetch(`${BASE}/models`);
    if (!res.ok) throw new Error(`OpenRouter models: ${res.status}`);
    const { data } = await res.json();
    return data.map((m) => ({ id: m.id, name: m.name })).sort((a, b) => a.id.localeCompare(b.id));
  },

  async *stream({ model, system, messages, signal }) {
    const body = {
      model,
      stream: true,
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages],
    };
    const res = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const err = new Error(`OpenRouter ${res.status}: ${await res.text()}`);
      err.status = res.status;
      throw err;
    }

    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue; // auch ": OPENROUTER PROCESSING" Kommentare
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        let json;
        try { json = JSON.parse(data); } catch { continue; }
        if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
        const text = json.choices?.[0]?.delta?.content;
        if (text) yield text;
      }
    }
  },
};
