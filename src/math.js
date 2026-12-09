// Math in replies. Discord can't render LaTeX, so display formulas ($$...$$, \[...\]) become PNG images
// attached to the reply, and short inline math ($...$, \(...\), stray \commands) becomes Unicode text.
// Rendering is local (MathJax to SVG, resvg to PNG): no model tokens, no network.

const BG = '#2b2d31'; // Discord's dark card color; readable in light mode too
const FG = '#f2f3f5';
const EX_PX = 9; // size of one TeX "ex" in output pixels (before the 2x zoom)
const MAX_IMAGES = 10; // Discord's attachment limit per message

let engine = null;
async function load() {
  if (engine) return engine;
  const [{ mathjax }, { TeX }, { SVG }, { liteAdaptor }, { RegisterHTMLHandler }, { AllPackages }, { Resvg }] = await Promise.all([
    import('mathjax-full/js/mathjax.js'), import('mathjax-full/js/input/tex.js'), import('mathjax-full/js/output/svg.js'),
    import('mathjax-full/js/adaptors/liteAdaptor.js'), import('mathjax-full/js/handlers/html.js'), import('mathjax-full/js/input/tex/AllPackages.js'),
    import('@resvg/resvg-js'),
  ]);
  const adaptor = liteAdaptor();
  RegisterHTMLHandler(adaptor);
  const doc = mathjax.document('', {
    InputJax: new TeX({ packages: AllPackages.filter((p) => !['bussproofs', 'autoload', 'require'].includes(p)), formatError: (jax, err) => { throw err; } }),
    OutputJax: new SVG({ fontCache: 'none' }),
  });
  engine = { adaptor, doc, Resvg };
  return engine;
}

// One formula to PNG. Throws on TeX errors.
export async function texToPng(tex, { display = true } = {}) {
  const { adaptor, doc, Resvg } = await load();
  const node = doc.convert(tex, { display, em: 16, ex: 8, containerWidth: 1200 });
  let svg = adaptor.innerHTML(node);
  if (/data-mjx-error|merror/.test(svg)) throw new Error('TeX error');
  const exw = +(svg.match(/width="([\d.]+)ex"/)?.[1] || 0), exh = +(svg.match(/height="([\d.]+)ex"/)?.[1] || 0);
  if (!exw || !exh) throw new Error('no size');
  const w = Math.ceil(exw * EX_PX), h = Math.ceil(exh * EX_PX), pad = 14;
  svg = svg.replace(/width="[\d.]+ex"/, `width="${w}"`).replace(/height="[\d.]+ex"/, `height="${h}"`).replace(/style="[^"]*"/, '')
    .replace(/currentColor/g, FG);
  const outer = `<svg xmlns="http://www.w3.org/2000/svg" width="${w + pad * 2}" height="${h + pad * 2}"><rect width="100%" height="100%" rx="8" fill="${BG}"/><g transform="translate(${pad},${pad})" fill="${FG}" stroke="${FG}" stroke-width="0">${svg}</g></svg>`;
  const png = new Resvg(outer, { fitTo: { mode: 'zoom', value: 2 }, background: BG }).render().asPng();
  return Buffer.from(png);
}

// ---------- LaTeX to Unicode for inline bits ----------

const SYM = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  sum: 'Σ', prod: '∏', int: '∫', oint: '∮', infty: '∞', partial: '∂', nabla: '∇', le: '≤', leq: '≤', ge: '≥', geq: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡', sim: '∼', propto: '∝',
  cdot: '·', times: '×', div: '÷', pm: '±', mp: '∓', to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐', iff: '⇔', Leftrightarrow: '⇔', implies: '⇒', mapsto: '↦',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇', cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅', forall: '∀', exists: '∃', neg: '¬', land: '∧', lor: '∨', wedge: '∧', vee: '∨',
  ldots: '…', cdots: '⋯', dots: '…', mid: '|', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉', langle: '⟨', rangle: '⟩', circ: '∘', degree: '°', star: '⋆', ast: '∗', prime: '′', ell: 'ℓ', hbar: 'ħ',
  mathbb: '', quad: ' ', qquad: '  ', ',': ' ', ';': ' ', ':': ' ', '!': '', ' ': ' ', '{': '{', '}': '}', '%': '%', '$': '$', '_': '_', '&': '&', '#': '#',
};
const WORDS = new Set(['log', 'ln', 'lg', 'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'exp', 'max', 'min', 'lim', 'sup', 'inf', 'det', 'gcd', 'deg', 'arg', 'Pr', 'mod', 'bmod']);
const BB = { R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ', E: '𝔼' };
const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', i: 'ⁱ', k: 'ᵏ', x: 'ˣ', T: 'ᵀ', '*': '*', '′': '′' };
const SUB = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', n: 'ₙ', m: 'ₘ', x: 'ₓ', a: 'ₐ', e: 'ₑ', o: 'ₒ', r: 'ᵣ', t: 'ₜ' };

// Read one argument: {...} (balanced) or a single token.
function arg(s, i) {
  while (s[i] === ' ') i++;
  if (s[i] === '{') {
    let d = 0, j = i;
    for (; j < s.length; j++) { if (s[j] === '{') d++; else if (s[j] === '}' && --d === 0) break; }
    return [s.slice(i + 1, j), j + 1];
  }
  if (s[i] === '\\') { const m = s.slice(i).match(/^\\[a-zA-Z]+|^\\./); return [m[0], i + m[0].length]; }
  return [s[i] ?? '', i + 1];
}
const simple = (t) => /^[\w.′]+$/.test(t) || /^[α-ωΑ-Ω]$/.test(t);
const script = (t, map, mark) => ([...t].every((c) => map[c]) ? [...t].map((c) => map[c]).join('') : `${mark}${simple(t) ? t : `(${t})`}`);

export function texToUnicode(tex) {
  const s = String(tex);
  let out = '';
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === '\\') {
      const m = s.slice(i).match(/^\\([a-zA-Z]+|.)/);
      const name = m[1];
      i += m[0].length;
      if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
        let a, b; [a, i] = arg(s, i); [b, i] = arg(s, i);
        a = texToUnicode(a); b = texToUnicode(b);
        out += `${simple(a) ? a : `(${a})`}/${simple(b) ? b : `(${b})`}`;
      } else if (name === 'binom' || name === 'dbinom' || name === 'tbinom' || name === 'choose') {
        let a, b; [a, i] = arg(s, i); [b, i] = arg(s, i);
        out += `C(${texToUnicode(a)}, ${texToUnicode(b)})`;
      } else if (name === 'sqrt') {
        let n = null;
        if (s[i] === '[') { const j = s.indexOf(']', i); n = s.slice(i + 1, j); i = j + 1; }
        let a; [a, i] = arg(s, i); a = texToUnicode(a);
        out += `${n === '3' ? '∛' : n === '4' ? '∜' : n ? `${n}√` : '√'}${simple(a) ? a : `(${a})`}`;
      } else if (['text', 'textrm', 'textbf', 'textit', 'mathrm', 'mathbf', 'mathit', 'operatorname', 'mbox', 'mathsf', 'boldsymbol', 'bm'].includes(name)) {
        let a; [a, i] = arg(s, i); out += texToUnicode(a);
      } else if (name === 'mathbb') {
        let a; [a, i] = arg(s, i); out += BB[a] || a;
      } else if (['left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'displaystyle', 'textstyle', 'limits', 'nolimits'].includes(name)) {
        if (s[i] === '.') i++;
      } else if (name === 'overline' || name === 'bar' || name === 'hat' || name === 'vec' || name === 'tilde' || name === 'dot') {
        let a; [a, i] = arg(s, i); out += texToUnicode(a) + ({ overline: '\u0305', bar: '\u0304', hat: '\u0302', vec: '\u20d7', tilde: '\u0303', dot: '\u0307' }[name]);
      } else if (WORDS.has(name)) out += name === 'bmod' ? ' mod ' : name;
      else if (name in SYM) out += SYM[name];
      else out += `\\${name}`; // unknown: leave it (caller decides)
    } else if (c === '^' || c === '_') {
      let a; [a, i] = arg(s, i + 1);
      a = texToUnicode(a);
      out += c === '^' ? script(a, SUP, '^') : script(a, SUB, '_');
    } else if (c === '{' || c === '}') i++;
    else if (c === '~') { out += ' '; i++; }
    else { out += c === '-' ? '−' : c; i++; }
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

// ---------- reply processing ----------

const MONEYISH = /^\d[\d,.]*(\s|$)/;
function inlineMathOk(c) {
  if (MONEYISH.test(c)) return false;
  return /[\\^_{}]/.test(c) || /^[A-Za-z]$/.test(c) || (/^[A-Za-z0-9+\-*/=<>()., ]{1,40}$/.test(c) && /[A-Za-z]/.test(c) && /[=+\-*/<>]/.test(c) && !/\b[a-z]{4,}\b/i.test(c));
}

// Returns { text, files: [{ attachment, name, marker }] }. Never throws; on any failure the formula stays as text.
export async function renderMath(text) {
  if (!text || !/[$\\]/.test(text)) return { text, files: [] };
  // Leave code untouched.
  const keep = [];
  let t = text.replace(/```[\s\S]*?```|`[^`\n]+`/g, (m) => `\u0000${keep.push(m) - 1}\u0000`);
  const blocks = [];
  t = t.replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g, (m, a, b) => `\u0001${blocks.push((a ?? b).trim()) - 1}\u0001`);
  // Inline math: Unicode when it converts cleanly, otherwise an image too.
  t = t.replace(/\\\(([\s\S]+?)\\\)|(?<![\\$\w])\$(?![\s$])([^$\n]{1,200}?)(?<![\s\\])\$(?![\w$])/g, (m, a, b) => {
    const tex = a ?? b;
    if (b !== undefined && !inlineMathOk(b)) return m;
    const u = texToUnicode(tex);
    if (!u.includes('\\') && u.length <= 80) return u;
    return `\u0001${blocks.push(tex.trim()) - 1}\u0001`;
  });
  // Stray LaTeX with no delimiters (e.g. "Sum = \binom{m-n}{r-n}"): convert the command runs in place.
  t = t.replace(/(?:\\[a-zA-Z]+(?:\{[^{}\n]*(?:\{[^{}\n]*\}[^{}\n]*)*\})*|[\^_]\{[^{}\n]*\})+/g, (m) => {
    const u = texToUnicode(m);
    return u.includes('\\') ? m : u;
  });

  const files = [];
  if (blocks.length) {
    const many = blocks.length > 1;
    for (let k = 0; k < blocks.length; k++) {
      const tex = blocks[k];
      let png = null;
      if (files.length < MAX_IMAGES) {
        const tagged = many ? `${tex.replace(/\\tag\{[^}]*\}/g, '')} \\qquad \\text{(${files.length + 1})}` : tex;
        try { png = await texToPng(tagged, { display: true }); } catch { try { png = await texToPng(tex, { display: true }); } catch { png = null; } }
      }
      if (png) files.push({ attachment: png, name: `formula-${files.length + 1}.png`, index: k, n: files.length + 1 });
    }
    const byIndex = new Map(files.map((f) => [f.index, f]));
    t = t.replace(/\u0001(\d+)\u0001/g, (m, k) => {
      const f = byIndex.get(+k);
      if (!f) { const u = texToUnicode(blocks[+k]); return u.includes('\\') ? `\`${blocks[+k]}\`` : u; }
      f.marker = files.length > 1 ? `(${f.n})` : '';
      return files.length > 1 ? `(${f.n})` : '\u0002';
    });
    // A lone formula that sat on its own line disappears from the text (the image follows); mid-sentence it says "(below)".
    t = t.split('\n').map((line) => (line.trim() === '\u0002' || /^[*_\s]*\u0002[*_\s:.]*$/.test(line) ? '\u0003' : line.replace(/\u0002/g, '(below)'))).join('\n');
  }
  const restore = (x) => x.replace(/\u0000(\d+)\u0000/g, (m, k) => keep[+k]).replace(/\n{3,}/g, '\n\n').trim();
  // A single formula on its own line: the reply is split there so it reads text, formula, then the rest.
  let after = '';
  const cut = t.indexOf('\u0003');
  if (files.length === 1 && cut >= 0) { after = restore(t.slice(cut + 1).replace(/\u0003/g, '')); t = t.slice(0, cut); }
  t = restore(t.replace(/\u0003\n?/g, ''));
  return { text: t, after, files: files.map(({ attachment, name, marker }) => ({ attachment, name, marker })) };
}
