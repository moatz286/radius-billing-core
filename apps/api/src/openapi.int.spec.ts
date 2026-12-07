import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildOpenApi } from './openapi.js';
import { startTestApp, type TestApp } from './testing/test-app.js';

describe('OpenAPI document', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startTestApp('radius_openapi');
  });
  afterAll(async () => {
    await t.close();
  });

  it('lists the routes and shows request bodies from the Zod schemas', () => {
    const doc = buildOpenApi(t.app);
    const paths = Object.keys(doc.paths);
    expect(paths.length).toBeGreaterThan(100);
    expect(paths).toContain('/subscribers/import');
    expect(paths).toContain('/docs-json');
    const imp = (doc.paths['/subscribers/import'] as any).post;
    const schema = imp.requestBody?.content?.['application/json']?.schema;
    expect(JSON.stringify(schema)).toContain('dryRun');
  });
});
