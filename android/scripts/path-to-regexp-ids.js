// Replacement for path-to-regexp 8.4.2's three identifier regexes (spliced in by patch-bundle.js).
//
// Why: nodejs-mobile's libnode rejects the Unicode property escapes in the originals at parse time —
// the /^[$_\p{ID_Start}]$/u literal throws a SyntaxError while the module is parsed (regex literals
// compile then, so no try/catch around the original `const` lines could ever run), because that V8
// build carries reduced Unicode property data. Desktop Node 18 parses the very same file fine.
//
// These stand-ins validate ASCII identifiers. Every route pattern this app defines uses ASCII
// parameter names, `$` and `_` stay allowed exactly as before, and ZWNJ/ZWJ remain in
// ID_CONTINUE/ID as in the original — written as \u200c / \u200d escape
// sequences, never as literal bytes, so the file survives every editor and transfer intact.
const ID_START = /^[$A-Za-z_]$/;
const ID_CONTINUE = /^[$A-Za-z0-9_\u200c\u200d]$/;
const ID = /^[$A-Za-z_][$A-Za-z0-9_\u200c\u200d]*$/;