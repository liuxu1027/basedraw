import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production';

function getAiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const cadResponseSchema = {
  type: Type.OBJECT,
  properties: {
    assemblyName: {
      type: Type.STRING,
      description: 'Concise name for the generated 3D assembly or 2D drawing.',
    },
    mode: {
      type: Type.STRING,
      description: 'Either "3d_assembly" or "2d_sketch".',
    },
    summary: {
      type: Type.STRING,
      description: 'Brief 1-sentence description of the generated geometry structure.',
    },
    parts: {
      type: Type.ARRAY,
      description: 'List of 3D sub-parts forming the composite model. Populate for 3d_assembly.',
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Part name, e.g. "桌面", "左前腿", "法兰底座".' },
          shape: {
            type: Type.STRING,
            description: 'One of: box, cylinder, cone, sphere, torus, extrude, lathe, tube.',
          },
          color: { type: Type.STRING, description: 'Hex color like "#38BDF8" or "#94A3B8".' },
          roughness: { type: Type.NUMBER, description: 'PBR roughness 0.05 to 1.0.' },
          metalness: { type: Type.NUMBER, description: 'PBR metalness 0.0 to 1.0.' },
          position: {
            type: Type.ARRAY,
            items: { type: Type.NUMBER },
            description: '[x, y, z] center position in meters (ground is y=0, total model size ~1 to 4 meters).',
          },
          rotation: {
            type: Type.ARRAY,
            items: { type: Type.NUMBER },
            description: '[rx, ry, rz] Euler rotation in radians.',
          },
          scale: {
            type: Type.ARRAY,
            items: { type: Type.NUMBER },
            description: '[sx, sy, sz] scale factors, usually [1, 1, 1].',
          },
          explodeOffset: {
            type: Type.ARRAY,
            items: { type: Type.NUMBER },
            description: '[dx, dy, dz] displacement vector when exploded view is dragged to 100%.',
          },
          width: { type: Type.NUMBER, description: 'Box width (X).' },
          height: { type: Type.NUMBER, description: 'Box/Cylinder/Cone height (Y).' },
          depth: { type: Type.NUMBER, description: 'Box depth (Z) or extrude depth.' },
          radiusTop: { type: Type.NUMBER, description: 'Top radius for cylinder/sphere/torus.' },
          radiusBottom: { type: Type.NUMBER, description: 'Bottom radius for cylinder/cone.' },
          radialSegments: { type: Type.NUMBER, description: 'Segment count (e.g. 6 for hex, 32 for smooth).' },
          tubeRadius: { type: Type.NUMBER, description: 'Tube or torus cross-section radius.' },
          polygonPoints: {
            type: Type.ARRAY,
            description: '2D polygon points [[x, y], ...] for extrude or lathe profile [r, y].',
            items: {
              type: Type.ARRAY,
              items: { type: Type.NUMBER },
            },
          },
          curvePoints: {
            type: Type.ARRAY,
            description: '3D path points [[x, y, z], ...] for tube shape.',
            items: {
              type: Type.ARRAY,
              items: { type: Type.NUMBER },
            },
          },
        },
        required: ['name', 'shape', 'color', 'position', 'rotation'],
      },
    },
    sketches: {
      type: Type.ARRAY,
      description: 'List of 2D sketch entities on the XZ or XY plane. Populate for 2d_sketch or reference floor plans.',
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          sketchType: {
            type: Type.STRING,
            description: 'One of: line, polyline, rect, circle, polygon.',
          },
          closed: { type: Type.BOOLEAN },
          color: { type: Type.STRING },
          points: {
            type: Type.ARRAY,
            description: '2D points [[x, z], ...] on ground plane.',
            items: {
              type: Type.ARRAY,
              items: { type: Type.NUMBER },
            },
          },
          extrudeDepth: {
            type: Type.NUMBER,
            description: 'Optional suggested extrusion height in meters (0 for pure 2D).',
          },
        },
        required: ['name', 'sketchType', 'closed', 'points'],
      },
    },
  },
  required: ['assemblyName', 'mode', 'summary', 'parts', 'sketches'],
};

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.post('/api/ai/generate', async (req, res) => {
    try {
      const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
      const targetMode = typeof req.body?.targetMode === 'string' ? req.body.targetMode : 'auto';
      const unit = typeof req.body?.unit === 'string' ? req.body.unit : 'm';

      if (!prompt) {
        return res.status(400).json({ error: '请输入模型或图纸的描述提示词。' });
      }

      const ai = getAiClient();
      if (!ai) {
        return res.status(503).json({
          error: '未检测到 GEMINI_API_KEY 环境变量，请在 Settings > Secrets 中配置后再试。',
        });
      }

      const systemInstruction = `You are a precision 2D/3D CAD parametric geometry architect.
Convert the user's natural language description into an accurate, editable, modular CAD structure in JSON.
Rules:
1. Coordinate system: Right-handed Y-up. Ground plane is Y = 0. All standing 3D objects should rest cleanly on Y >= 0 (remember box/cylinder centers are at height/2 if resting on y=0).
2. Scale: World units are meters (typical furniture/mechanical assembly fits within 0.5 to 4.0 meters). User's display unit is "${unit}", interpret any explicit dimensions accordingly (e.g. 120mm = 0.12m, 80cm = 0.8m).
3. Mode selection:
   - Target mode hint: "${targetMode}".
   - If targetMode is "2d" or the user explicitly asks for a 2D drawing/floor plan/sketch/blueprint/outline, set mode="2d_sketch", populate "sketches" with clean 2D geometry (points [[x, z], ...]), and leave "parts" empty.
   - Otherwise set mode="3d_assembly" and decompose the object into 3 to 14 distinct, accurately aligned, non-overlapping or properly joined sub-parts in "parts" so the user can inspect, split, explode, mirror, and measure each part!
4. Visual & Material precision:
   - Vary roughness and metalness realistically between parts (e.g., brushed steel metalness 0.85 roughness 0.25, matte wood metalness 0.0 roughness 0.72, painted aluminum metalness 0.6 roughness 0.35).
   - Provide meaningful "explodeOffset" vectors [dx, dy, dz] pointing outward from the assembly center so the Exploded View slider separates parts cleanly.
   - Use "extrude" with "polygonPoints" for L-brackets, roofs, profiles, gears, or irregular slabs; use "lathe" for turned shafts, bowls, vases, nozzles; use "tube" for pipes, handles, frames; use "box", "cylinder", "cone", "sphere", "torus" for clean mechanical/architectural components.
   - Never leave required arrays missing: always include both "parts" and "sketches" arrays (empty array [] for the unused one).`;

      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const attempts = [
        { model: 'gemini-4-hydrogen', delayMs: 0, lowThink: true },
        { model: 'gemini-3.1-flash-lite', delayMs: 600, lowThink: false },
      ];

      let response: Awaited<ReturnType<typeof ai.models.generateContent>> | null = null;
      let lastErr: unknown = null;

      for (const attempt of attempts) {
        if (attempt.delayMs > 0) await sleep(attempt.delayMs);
        try {
          response = await ai.models.generateContent({
            model: attempt.model,
            contents: prompt,
            config: {
              systemInstruction,
              responseMimeType: 'application/json',
              responseSchema: cadResponseSchema,
              ...(attempt.lowThink
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                : {}),
            },
          });
          break;
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          const isTransient = msg.includes('503') || msg.includes('UNAVAILABLE') || msg.includes('high demand') || msg.includes('429');
          if (!isTransient) throw err;
        }
      }

      if (!response) {
        throw lastErr;
      }

      let rawText = (response.text ?? '').trim();
      if (!rawText) {
        return res.status(502).json({ error: 'AI 未返回有效几何数据，请尝试更具体地描述结构。' });
      }

      rawText = rawText
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      const firstBrace = rawText.indexOf('{');
      const lastBrace = rawText.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        rawText = rawText.slice(firstBrace, lastBrace + 1);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return res.status(502).json({
          error: 'AI 返回的几何 JSON 格式不完整，请再点一次生成重试。',
        });
      }
      return res.json(parsed);
    } catch (err) {
      console.error('AI CAD generation error:', err);
      const message = err instanceof Error ? err.message : '生成失败';
      if (message.includes('API_KEY_INVALID') || message.includes('PERMISSION_DENIED')) {
        return res.status(403).json({
          error: 'Gemini API 密钥无效或无权限，请检查 Settings > Secrets 中的密钥设置。',
        });
      }
      if (message.includes('503') || message.includes('UNAVAILABLE') || message.includes('high demand')) {
        return res.status(503).json({
          error: 'AI 服务当前请求高峰期暂时繁忙（503），已自动重试仍未响应，请稍等几秒后再次点击生成。',
        });
      }
      if (message.includes('429') || message.includes('RESOURCE_EXHAUSTED')) {
        return res.status(429).json({
          error: '当前请求配额已达上限（429），请稍后再试或检查 API 配额设置。',
        });
      }
      return res.status(500).json({
        error: `AI 模型生成失败: ${message}`,
      });
    }
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`VectorForge CAD server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
