import { SaxesParser } from 'saxes';

const maxSize = 10 * 1024 * 1024;
const prefix = 'diagrams/';
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff'
};

function json(value, status = 200, extra = {}) {
  return Response.json(value, { status, headers: { ...headers, ...extra } });
}

function failure(message, status) {
  return json({ error: message }, status);
}

async function readDiagram(request) {
  if (!request.body || Number(request.headers.get('Content-Length')) > maxSize) {
    return { error: failure('文件不能为空或超过 10 MiB。', 413) };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxSize) {
      await reader.cancel();
      return { error: failure('文件超过 10 MiB。', 413) };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  chunks.length = 0;
  try {
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parser = new SaxesParser();
    let root;
    parser.on('opentag', tag => { root ??= tag.name; });
    parser.on('doctype', () => { throw new Error('DOCTYPE'); });
    parser.write(xml).close();
    if (!['mxfile', 'mxGraphModel'].includes(root)) throw new Error('Invalid diagram root');
    return { bytes };
  } catch {
    return { error: failure('请上传有效的 .drawio 或 draw.io XML 文件。', 400) };
  }
}

function describe(object, id) {
  return { id, name: object.customMetadata?.name || '未命名绘图',
    updated: object.uploaded.toISOString(), size: object.size, etag: object.httpEtag };
}

function diagramName(url) {
  const name = url.searchParams.get('name')?.trim().replace(/\.drawio$/i, '');
  return name && name.length <= 180 && !/[\x00-\x1f\x7f]/.test(name) ? name : null;
}

function xmlResponse(object) {
  return new Response(object.body, {
    headers: {
      ...headers,
      ETag: object.httpEtag,
      // Cloudflare can weaken the HTTP ETag when serving a compressed response.
      'X-Diagram-Version': object.httpEtag,
      'Content-Type': 'text/plain; charset=utf-8'
    }
  });
}

async function diagrams(request, bucket, url) {
  const method = request.method;
  const id = url.searchParams.get('id');
  const key = prefix + id;
  if (id !== null && !idPattern.test(id)) return failure('无效的流程图编号。', 400);

  if (method === 'GET' && id === null) {
    const list = await bucket.list({
      prefix, limit: 200, include: ['customMetadata'],
      cursor: url.searchParams.get('cursor') || undefined
    });
    return json({
      files: list.objects.filter(object => !object.customMetadata?.deleted)
        .map(object => describe(object, object.key.slice(prefix.length))),
      next: list.truncated ? list.cursor : null
    });
  }

  if (method === 'GET') {
    const object = await bucket.get(key);
    if (!object) return failure('流程图不存在。', 404);
    if (object.customMetadata?.deleted) {
      await object.body?.cancel();
      return failure('流程图不存在。', 404);
    }
    return xmlResponse(object);
  }

  if (method === 'POST' && id === null) {
    const name = diagramName(url);
    if (!name) {
      return failure('请输入有效的文件名。', 400);
    }
    const { bytes, error } = await readDiagram(request);
    if (error) return error;
    const newId = crypto.randomUUID();
    const object = await bucket.put(prefix + newId, bytes, { customMetadata: { name } });
    return json(describe(object, newId), 201, {
      ETag: object.httpEtag,
      'X-Diagram-Version': object.httpEtag
    });
  }

  if (['PUT', 'PATCH', 'DELETE'].includes(method) && id !== null) {
    const etag = request.headers.get('If-Match');
    if (!etag || !/^"[a-f0-9]{32}"$/.test(etag)) return failure('缺少当前版本。', 428);
    const nextName = method === 'PATCH' ? diagramName(url) : null;
    if (method === 'PATCH' && !nextName) return failure('请输入有效的文件名。', 400);
    const existing = method === 'PATCH' ? await bucket.get(key) : await bucket.head(key);
    if (!existing || existing.customMetadata?.deleted) {
      await existing?.body?.cancel();
      return failure('流程图不存在。', 404);
    }
    const conflict = () => failure('云端已有新版本。请刷新列表或重新打开流程图后重试。', 412);
    if (existing.httpEtag !== etag) {
      await existing.body?.cancel();
      return conflict();
    }
    const options = {
      onlyIf: { etagMatches: etag.slice(1, -1) },
      customMetadata: { ...existing.customMetadata }
    };
    let contents;
    if (method === 'DELETE') {
      // R2 delete has no precondition. Invalidate the current version before removing it.
      options.customMetadata = { deleted: 'true' };
      contents = crypto.randomUUID();
    } else if (method === 'PATCH') {
      options.customMetadata.name = nextName;
      contents = await existing.arrayBuffer();
    } else {
      const { bytes, error } = await readDiagram(request);
      if (error) return error;
      contents = bytes;
    }
    const object = await bucket.put(key, contents, options);
    if (!object) return conflict();
    if (method === 'DELETE') {
      try {
        await bucket.delete(key);
      } catch {
        try {
          await bucket.delete(key);
        } catch (cleanupError) {
          console.error('diagram tombstone delete failed', { name: cleanupError?.name });
        }
      }
      return new Response(null, { status: 204, headers });
    }
    return json(describe(object, id), 200, {
      ETag: object.httpEtag, 'X-Diagram-Version': object.httpEtag
    });
  }

  return failure('不支持此操作。', 405);
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  if (request.method !== 'GET' && request.headers.get('Origin') !== url.origin) {
    return failure('请求来源无效。', 403);
  }
  if (!env.DRAWIO_FILES) return failure('云端存储尚未绑定。', 503);
  try {
    return await diagrams(request, env.DRAWIO_FILES, url);
  } catch (error) {
    console.error('diagrams api failed', { method: request.method, name: error?.name });
    return failure('云端存储暂时不可用，请重试。', 503);
  }
}
