// AulaFlow · AI generation endpoint (Vercel serverless function)
// The Anthropic API key lives only in Vercel's environment variables (ANTHROPIC_API_KEY).
// Prompts are built here, on the server, so the page cannot be used as an open AI proxy.

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const MAX_PER_HOUR = Number(process.env.AI_MAX_PER_HOUR || 40); // per visitor (best effort)
const hits = new Map();

const clip = (v, n = 400) => String(v == null ? '' : v).slice(0, n);
const list = (a, n = 8, m = 200) => (Array.isArray(a) ? a.slice(0, n).map(x => clip(x, m)) : []);

function limited(ip) {
  const now = Date.now(), win = 3600e3;
  const arr = (hits.get(ip) || []).filter(t => now - t < win);
  arr.push(now); hits.set(ip, arr);
  return arr.length > MAX_PER_HOUR;
}

function profileText(p, lang) {
  if (!p || !p.done) return lang === 'es' ? 'Sin perfil del curso.' : 'No class profile available.';
  const L = [
    ['Students', p.n], ['Learning levels', p.niv], ['Autonomy', p.aut],
    ['Frequent barriers', p.barr], ['What works', p.estr], ['Local context', p.terr],
    ['Cultural/community elements', p.cult], ['Student interests', p.inter],
    ['Resources', list(p.rec).join(', ')], ['Other resources', p.otros]
  ].filter(([, v]) => v);
  return L.map(([k, v]) => `- ${k}: ${clip(v, 300)}`).join('\n');
}

const SYSTEM = lang => `You are AulaFlow's teaching assistant for primary school teachers in Chile.
Write in ${lang === 'es' ? 'Spanish (Chile), clear and professional' : 'clear, professional English'}.
Rules:
- Align strictly with the Learning Objective (LO) and indicators provided. Do not invent curriculum content or official codes.
- Use age-appropriate activities, concrete steps and realistic timing.
- Apply Universal Design for Learning: offer multiple means of engagement, representation and expression when relevant.
- Never include or ask for student names or personal data.
- For cultural or Indigenous content, stay respectful and general, use only what the teacher provided, and avoid stereotypes. If unsure, suggest the teacher verify with the community or official sources.
- Return ONLY valid JSON matching the requested schema. No markdown, no commentary.`;

function lessonPrompt(b) {
  return `Plan ONE lesson.
Grade: ${clip(b.grade, 40)} · Subject: ${clip(b.subject, 60)}
Unit: ${clip(b.unit, 120)}
Learning Objective ${clip(b.oaCode, 12)}: ${clip(b.oaText, 400)}
Indicators:\n${list(b.indicators).map(i => '- ' + i).join('\n')}
Teaching method: ${clip(b.method, 80)} · Length: ${Number(b.mins) === 45 ? 45 : 90} minutes (opening/main/closing ≈ ${Number(b.mins) === 45 ? '10/25/10' : '15/60/15'})
${b.title ? 'Lesson name chosen by the teacher: ' + clip(b.title, 120) : 'Propose a short, engaging lesson name.'}
${b.objective ? 'Lesson objective chosen by the teacher: ' + clip(b.objective, 300) : 'Propose a lesson objective that is one concrete part of the LO.'}
Previous lessons in this unit (avoid repeating): ${list(b.previous, 12, 100).join(' | ') || 'none'}

JSON schema:
{"title":string,"sub":string (one sentence describing the focus),"obj":string,"inicio":[2-3 strings],"desarrollo":[3-5 strings],"cierre":[2 strings],"rec":[2-5 strings],"eval":[2-3 strings]}`;
}

function materialPrompt(b) {
  const schemas = {
    guia: '{"title":string,"objective":string,"activities":[{"title":string,"instructions":string,"questions":[2-4 strings]}] (2 activities),"challenge":string}',
    ticket: '{"title":string,"questions":[2-3 strings]}',
    ppt: '{"title":string,"slides":[{"label":string,"text":string}] (5-7 slides)}',
    rubric: '{"title":string,"rows":[{"indicator":string,"l3":string,"l2":string,"l1":string}] (one row per indicator)}'
  };
  const names = { guia: 'student worksheet', ticket: 'exit ticket', ppt: 'slide outline for the lesson', rubric: 'assessment rubric (3 = achieved, 2 = developing, 1 = not yet)' };
  const t = schemas[b.type] ? b.type : 'guia';
  return `Create a ${names[t]} for this lesson, adapted to THIS class.
Grade: ${clip(b.grade, 40)} · Subject: ${clip(b.subject, 60)} · Class: ${clip(b.className, 40)}
Learning Objective ${clip(b.oaCode, 12)}: ${clip(b.oaText, 400)}
Indicators:\n${list(b.indicators).map(i => '- ' + i).join('\n')}
Lesson: ${clip(b.lessonTitle, 120)} — objective: ${clip(b.lessonObjective, 300)}
Main activities: ${list(b.lessonActivities, 6, 200).join(' | ')}
Class profile (adapt difficulty, language, scaffolding, examples and resources to it):
${profileText(b.profile, b.lang)}
Write the material addressed to students (except the rubric, which is for the teacher).

JSON schema:
${schemas[t]}`;
}

function parseJSON(text) {
  try { return JSON.parse(text); } catch (e) {}
  const a = text.indexOf('{'), z = text.lastIndexOf('}');
  if (a >= 0 && z > a) { try { return JSON.parse(text.slice(a, z + 1)); } catch (e) {} }
  return null;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const configured = !!process.env.ANTHROPIC_API_KEY;
  if (req.method === 'GET') return res.status(200).json({ ok: true, configured, model: MODEL });
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  if (!configured) return res.status(503).json({ error: 'not_configured' });

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (limited(ip)) return res.status(429).json({ error: 'rate_limited' });

  const b = typeof req.body === 'string' ? (parseJSON(req.body) || {}) : (req.body || {});
  const lang = b.lang === 'es' ? 'es' : 'en';
  const prompt = b.kind === 'material' ? materialPrompt({ ...b, lang }) : lessonPrompt(b);

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({ model: MODEL, max_tokens: 1800, system: SYSTEM(lang), messages: [{ role: 'user', content: prompt }] })
    });
    const data = await r.json();
    if (!r.ok) return res.status(502).json({ error: 'upstream', detail: (data && data.error && data.error.type) || r.status });
    const text = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    const json = parseJSON(text);
    if (!json) return res.status(502).json({ error: 'bad_json' });
    return res.status(200).json({ ok: true, model: MODEL, result: json });
  } catch (e) {
    return res.status(502).json({ error: 'network' });
  }
};
