// Arma el "antes / después" de un evento de modificación con SOLO los campos auditados que cambiaron.
// Compara como texto (la base devuelve números donde el front manda strings: 30111222 vs '30111222').
// Devuelve null si no cambió ninguno: en ese caso no se registra evento (handoff 3.5-DE §2).
export function diffCampos(
    antes: Record<string, any>,
    despues: Record<string, any>,
    campos: string[]
): { antes: Record<string, any>, despues: Record<string, any> } | null {
    const a: Record<string, any> = {};
    const d: Record<string, any> = {};
    for (const c of campos) {
        const vA = antes[c] ?? null;
        const vD = despues[c] ?? null;
        if (String(vA ?? '') !== String(vD ?? '')) {
            a[c] = vA;
            d[c] = vD;
        }
    }
    return Object.keys(d).length ? { antes: a, despues: d } : null;
}
