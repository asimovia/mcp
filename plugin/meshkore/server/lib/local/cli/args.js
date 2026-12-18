export function parseArgs(argv) {
    const out = { _: [], flags: {} };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith("--")) {
            const eq = a.indexOf("=");
            if (eq > 0)
                out.flags[a.slice(2, eq)] = a.slice(eq + 1);
            else {
                const next = argv[i + 1];
                if (next !== undefined && !next.startsWith("--")) {
                    out.flags[a.slice(2)] = next;
                    i++;
                }
                else
                    out.flags[a.slice(2)] = true;
            }
        }
        else
            out._.push(a);
    }
    return out;
}
export const flag = (a, k) => (typeof a.flags[k] === "string" ? a.flags[k] : undefined);
