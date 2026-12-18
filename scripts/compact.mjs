import { parse } from "acorn";
import { transform } from "esbuild";

const phraseThreshold = 20;

// Each two-byte token stands for one repeated phrase. Keep the dictionary
// flat so restoring the table takes one replace, regardless of its size.
function packStrings(values) {
  const original = values.join("\0");
  const counts = new Map();
  for (const value of values) {
    const words = value.match(/\w+|\W/gu);
    for (let i = 0; i < words.length; i++) {
      let phrase = "";
      for (let j = i; j < words.length && j < i + 18; j++) {
        phrase += words[j];
        if (phrase.length >= 2) counts.set(phrase, (counts.get(phrase) || 0) + 1);
      }
    }
  }
  function saving(text, count) {
    const bytes = Buffer.byteLength(text);
    return (bytes - 2) * count - bytes - 2;
  }
  const candidates = [...counts].map(([text, count]) => [text, saving(text, count)])
    .filter(([, bytes]) => bytes > 0).sort((a, b) => b[1] - a[1]);
  const markers = "|~^$+@!?&*";
  const phrases = [...markers];
  let packed = original;
  for (const [text] of candidates) {
    if (phrases.length === markers.length * 64) break;
    const first = packed.indexOf(text);
    if (first < 0 || packed.indexOf(text, first + text.length) < 0) continue;
    const parts = packed.split(text);
    if (saving(text, parts.length - 1) <= 0) continue;
    packed = parts.join(String.fromCharCode(0x100 + phrases.length));
    phrases.push(text);
  }
  // Use ASCII pairs in the file. Literal markers occupy the first slots.
  const tokens = new RegExp(`[${markers}\\u0100-\\u03ff]`, "g");
  packed = packed.replace(tokens, c => {
    const index = c.charCodeAt(0) >= 256 ? c.charCodeAt(0) - 256 : markers.indexOf(c);
    return markers[index >> 6] + String.fromCharCode(48 + index % 64);
  });
  const restore = (data, words, prefix) => data.replace(new RegExp("[" + prefix + "][0-o]", "g"),
    pair => words[prefix.indexOf(pair[0]) * 64 + pair.charCodeAt(1) - 48]).split("\0");
  if (restore(packed, phrases, markers).join("\0") !== original) throw new Error("String table mismatch");
  return `(${restore})(${JSON.stringify(packed)},${JSON.stringify(phrases.join("\0"))}.split("\\0"),"${markers}")`;
}

// Work on the final localized IIFE. Reuse the actual property strings rather
// than renaming keys shared with Steam, storage, and other userscripts.
export async function compactBundle(source) {
  const uses = new Map();
  function record(value, node, before = " ", after = " ", start = node.start) {
    // Leave strings containing the separator or a dictionary token inline.
    if (!value || /[\0\u0100-\u03ff]/.test(value)) return;
    if (!uses.has(value)) uses.set(value, []);
    uses.get(value).push({ start, end: node.end, before, after });
  }
  function visit(node, parent) {
    if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
      const key = node.property;
      record(key.name, key, "[", "]", node.optional ? key.start : source.lastIndexOf(".", key.start));
    } else if (node.type === "Property" && !node.computed && !node.shorthand
        && node.key.type === "Identifier" && node.key.name !== "__proto__") {
      record(node.key.name, node.key, "[", "]");
    } else if (node.type === "Literal" && typeof node.value === "string" && !parent.directive
        && !(parent.key === node && !parent.computed)) {
      record(node.value, node);
    } else if (node.type === "TemplateLiteral" && parent.type !== "TaggedTemplateExpression") {
      for (const part of node.quasis) {
        if (part.value.cooked.length >= phraseThreshold) record(part.value.cooked, part, "${", "}");
      }
    }
    for (const child of Object.values(node)) {
      if (child?.type) visit(child, node);
      else if (Array.isArray(child)) for (const item of child) if (item?.type) visit(item, node);
    }
  }
  visit(parse(source, { ecmaVersion: "latest" }));

  const names = [], values = [], edits = [];
  for (const value of [...uses.keys()].sort()) {
    const sites = uses.get(value);
    // Allow two bytes for a minified name and three for its table binding.
    const saved = sites.reduce((sum, { start, end, before, after }) =>
      sum + Buffer.byteLength(source.slice(start, end)) - 2 - before.trim().length - after.trim().length, 0);
    if (value.length < phraseThreshold && saved <= Buffer.byteLength(value) + 3) continue;
    const name = "__stchString" + names.length;
    names.push(name);
    values.push(value);
    for (const site of sites) edits.push({ ...site, name });
  }
  let body = "", position = 0;
  for (const { start, end, before, name, after } of edits.sort((a, b) => a.start - b.start)) {
    body += source.slice(position, start) + before + name + after;
    position = end;
  }
  body += source.slice(position);

  const globals = "document,Number,String,Math,Error,Object,Array,Date,JSON,Boolean,Promise,URLSearchParams,TypeError,globalThis,window,parseInt";
  const wrapped = `(([${names.join(",")}],${globals})=>{${body}})(${packStrings(values)},${globals})`;
  return (await transform(wrapped, { charset: "utf8", minify: true })).code;
}
