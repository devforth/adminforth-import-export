// a CSV cell starting with one of these is run as a formula by Excel and Google Sheets, so the export puts ' before it
export const FORMULA_START_RE = /^[=+\-@\t\r]/;

// takes off the ' the export put before a formula cell, so an exported file imports back unchanged
export function unescapeFormula(value: string): string {
  return value.startsWith("'") && FORMULA_START_RE.test(value.slice(1)) ? value.slice(1) : value;
}
