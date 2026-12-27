// Ver documentos/handoff_adminserver_terminales_puestos.md (CA-09 y CA-10):
// el heartbeat manda a AdminServer la lista de puestos (máximo 50, sin IP).
import { ArmarPuestosHeartbeat } from '../../src/services/heartbeatService';
import { q } from '../helpers/db';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('ArmarPuestosHeartbeat', () => {
  beforeEach(async () => { await q('DELETE FROM puestos'); });
  afterAll(async () => { await q('DELETE FROM puestos'); });

  test('arma la lista ordenada sin IP', async () => {
    await q(
      `INSERT INTO puestos (id, nombre, hostname, so, versionFront, ipUltima, esServidor, ultimoVisto) VALUES
       (?, NULL, 'PC-DEPO', NULL, '2.9.1', '192.168.0.11', 0, NOW() - INTERVAL 3 DAY),
       (?, 'Caja 1', 'PC-CAJA1', 'Windows 10', '2.9.7', '192.168.0.10', 1, NOW())`,
      [id(2), id(1)],
    );

    const puestos = await ArmarPuestosHeartbeat();

    expect(puestos).toHaveLength(2);
    expect(puestos.map(p => p.id)).toEqual([id(1), id(2)]);
    expect(puestos[0]).toMatchObject({
      nombre: 'Caja 1', hostname: 'PC-CAJA1', so: 'Windows 10', versionFront: '2.9.7', esServidor: true,
    });
    expect(puestos[1].esServidor).toBe(false);
    for (const p of puestos) {
      expect(Number.isInteger(p.segundosDesdeVisto)).toBe(true);
      expect(p.segundosDesdeVisto).toBeGreaterThanOrEqual(0);
      expect(p).not.toHaveProperty('ipUltima');
    }
    expect(puestos[1].segundosDesdeVisto).toBeGreaterThan(259000);
  });

  test('corta en 50', async () => {
    // El puesto n fue visto hace n minutos: los 50 más recientes son 1..50.
    for (let n = 1; n <= 55; n++) {
      await q('INSERT INTO puestos (id, ultimoVisto) VALUES (?, NOW() - INTERVAL ? MINUTE)', [id(n), n]);
    }

    const puestos = await ArmarPuestosHeartbeat();

    expect(puestos.map(p => p.id)).toEqual(Array.from({ length: 50 }, (_, i) => id(i + 1)));
  });
});
