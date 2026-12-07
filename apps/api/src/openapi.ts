import type { INestApplication } from '@nestjs/common';
import { z } from 'zod';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';

/** Zod's own converter, with dates (z.coerce.date) shown as ISO strings instead of failing. */
function convertZod(schema: unknown, options: { schemaType: 'input' | 'output' }) {
  const s = schema as { _zod?: unknown };
  if (!s?._zod) return undefined;
  const json = z.toJSONSchema(schema as z.ZodType, {
    target: 'openapi-3.0',
    io: options.schemaType,
    unrepresentable: 'any',
    override: (ctx) => {
      if (ctx.zodSchema._zod.def.type === 'date') {
        ctx.jsonSchema.type = 'string';
        ctx.jsonSchema.format = 'date-time';
      }
    },
  }) as Record<string, unknown> & { $defs?: Record<string, unknown> };
  const { $defs, $schema: _drop, ...rest } = json;
  return { schema: rest, components: $defs ?? {} };
}

/** The OpenAPI document, built from the controllers and their Zod schemas. */
export function buildOpenApi(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Radius billing API')
    .setDescription('Admin, reseller and customer-app API. Prose guides are in docs/*.md.')
    .setVersion('1.0')
    .addBearerAuth()
    .addSecurityRequirements('bearer')
    .build();
  const document = SwaggerModule.createDocument(app, config, { standardSchemaConverter: convertZod as never });
  // setup() serves the document outside Nest's router, so list its own route by hand.
  document.paths['/docs-json'] = {
    get: { summary: 'This OpenAPI document', responses: { '200': { description: 'The document' } } },
  };
  return document;
}

/** Interactive UI at /docs, JSON at /docs-json. */
export function setupOpenApi(app: INestApplication): void {
  SwaggerModule.setup('docs', app, () => buildOpenApi(app));
}
