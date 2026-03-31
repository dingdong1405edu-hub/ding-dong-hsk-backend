import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { z } from 'zod';
import Groq from 'groq-sdk';
import { createClient as createDeepgramClient } from '@deepgram/sdk';
import { PayOS } from '@payos/node';
import { PrismaClient } from '@prisma/client';

const app = express();
const port = Number(process.env.PORT || 8080);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

const prisma = process.env.DATABASE_URL ? new PrismaClient() : null;
const groq = process.env.GROQ_API_KEY ? new Groq({ apiKey: process.env.GROQ_API_KEY }) : null;
const deepgram = process.env.DEEPGRAM_API_KEY ? createDeepgramClient(process.env.DEEPGRAM_API_KEY) : null;
const payos = process.env.PAYOS_CLIENT_ID && process.env.PAYOS_API_KEY && process.env.PAYOS_CHECKSUM_KEY
  ? new PayOS({
      clientId: process.env.PAYOS_CLIENT_ID,
      apiKey: process.env.PAYOS_API_KEY,
      checksumKey: process.env.PAYOS_CHECKSUM_KEY,
    })
  : null;

app.use(cors({ origin: '*'}));
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true }));

function fallbackRoadmap(target, level) {
  return {
    target,
    level,
    weeks: [
      { week: 1, focus: 'Pinyin + chào hỏi + 30 từ vựng nền tảng' },
      { week: 2, focus: 'Ngữ pháp câu đơn + nghe hiểu HSK cơ bản' },
      { week: 3, focus: 'Luyện viết đoạn ngắn + shadowing' },
      { week: 4, focus: 'Mock test mini + sửa lỗi cá nhân hóa' },
    ],
    dailyPlan: [
      '20 phút từ vựng',
      '20 phút nghe - nhại',
      '20 phút luyện viết hoặc nói',
      '10 phút ôn lỗi sai cũ',
    ],
  };
}

async function askGroq(system, prompt, temperature = 0.5) {
  if (!groq) return null;
  const completion = await groq.chat.completions.create({
    model: 'llama-3.3-70b-versatile',
    temperature,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
  });
  return completion.choices[0]?.message?.content || null;
}

app.get('/api/health', async (_req, res) => {
  res.json({
    ok: true,
    app: 'ding-dong-hsk-backend',
    timestamp: new Date().toISOString(),
    integrations: {
      groq: Boolean(groq),
      deepgram: Boolean(deepgram),
      payos: Boolean(payos),
      database: Boolean(prisma),
    },
  });
});

app.post('/api/roadmap', async (req, res) => {
  const schema = z.object({
    email: z.string().email().optional().or(z.literal('')),
    target: z.string().min(2),
    level: z.string().min(1),
  });

  try {
    const { email, target, level } = schema.parse(req.body);
    let roadmap = fallbackRoadmap(target, level);

    const aiResult = await askGroq(
      'Bạn là chuyên gia luyện thi HSK cho người Việt. Trả về JSON với keys: summary, weeks (array {week, focus}), dailyPlan (array string), examTips (array string).',
      `Mục tiêu: ${target}\nTrình độ hiện tại: ${level}\nHãy tạo roadmap 4 tuần cực thực chiến cho ứng dụng Ding Dong HSK.`
    );

    if (aiResult) {
      try {
        roadmap = { ...roadmap, ...JSON.parse(aiResult), target, level };
      } catch {}
    }

    if (prisma) {
      try {
        await prisma.studyPlan.create({
          data: { email: email || null, target, level, roadmap: JSON.stringify(roadmap) },
        });
      } catch (dbError) {
        console.warn('studyPlan.create skipped:', dbError instanceof Error ? dbError.message : dbError);
      }
    }

    res.json({ ok: true, roadmap });
  } catch (error) {
    res.status(400).json({ ok: false, message: error instanceof Error ? error.message : 'Invalid request' });
  }
});

app.post('/api/ai/writing', async (req, res) => {
  const schema = z.object({
    email: z.string().email().optional().or(z.literal('')),
    topic: z.string().optional(),
    text: z.string().min(10),
    targetLevel: z.string().default('HSK 3'),
  });

  try {
    const { email, topic, text, targetLevel } = schema.parse(req.body);
    let feedback = {
      score: 78,
      corrected: text,
      mistakes: ['Câu còn hơi cứng', 'Thiếu từ nối tự nhiên'],
      vocabulary: ['因为', '所以', '虽然', '但是'],
      advice: 'Hãy rút gọn câu và ưu tiên cấu trúc HSK thông dụng.',
      sample: '这是一个更自然、更适合考试表达的版本。',
    };

    const aiResult = await askGroq(
      'Bạn là giáo viên chấm writing HSK. Trả về JSON với keys: score, corrected, mistakes(array), vocabulary(array), advice, sample.',
      `Cấp độ mục tiêu: ${targetLevel}\nChủ đề: ${topic || 'Tự do'}\nBài viết của học viên:\n${text}`
    );

    if (aiResult) {
      try {
        feedback = JSON.parse(aiResult);
      } catch {}
    }

    if (prisma) {
      try {
        await prisma.writingAttempt.create({
          data: { email: email || null, topic: topic || null, inputText: text, feedback: JSON.stringify(feedback) },
        });
      } catch (dbError) {
        console.warn('writingAttempt.create skipped:', dbError instanceof Error ? dbError.message : dbError);
      }
    }

    res.json({ ok: true, feedback });
  } catch (error) {
    res.status(400).json({ ok: false, message: error instanceof Error ? error.message : 'Invalid request' });
  }
});

app.post('/api/ai/speaking', upload.single('audio'), async (req, res) => {
  try {
    const transcriptFromBody = req.body.transcript?.trim();
    let transcript = transcriptFromBody || '';

    if (!transcript && req.file && deepgram) {
      const dgResult = await deepgram.listen.prerecorded.transcribeFile(req.file.buffer, {
        model: 'nova-3',
        smart_format: true,
        language: 'zh',
      });
      transcript = dgResult.result?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '';
    }

    if (!transcript) {
      return res.status(400).json({ ok: false, message: 'Cần transcript hoặc file audio.' });
    }

    let feedback = {
      score: 80,
      transcript,
      pronunciation: ['Âm cuối cần rõ hơn', 'Ngắt nghỉ tốt hơn ở câu 2'],
      naturalVersion: transcript,
      advice: 'Đọc chậm hơn 10% và nhấn trọng âm tự nhiên hơn.',
    };

    const aiResult = await askGroq(
      'Bạn là giám khảo speaking HSK. Trả về JSON với keys: score, transcript, pronunciation(array), naturalVersion, advice.',
      `Đây là transcript bài nói của học viên:\n${transcript}`
    );

    if (aiResult) {
      try {
        feedback = JSON.parse(aiResult);
      } catch {}
    }

    if (prisma) {
      try {
        await prisma.speakingAttempt.create({
          data: { transcript, feedback: JSON.stringify(feedback) },
        });
      } catch (dbError) {
        console.warn('speakingAttempt.create skipped:', dbError instanceof Error ? dbError.message : dbError);
      }
    }

    res.json({ ok: true, feedback });
  } catch (error) {
    res.status(500).json({ ok: false, message: error instanceof Error ? error.message : 'Speaking analysis failed' });
  }
});

app.post('/api/billing/checkout', async (req, res) => {
  const schema = z.object({
    email: z.string().email().optional().or(z.literal('')),
    plan: z.enum(['starter', 'pro', 'premium']).default('pro'),
  });

  const plans = {
    starter: { amount: 49000, label: 'Starter' },
    pro: { amount: 199000, label: 'Pro HSK' },
    premium: { amount: 349000, label: 'Premium HSK' },
  };

  try {
    const { email, plan } = schema.parse(req.body);
    const selected = plans[plan];

    if (!payos) {
      return res.json({
        ok: true,
        mode: 'mock',
        checkoutUrl: null,
        amount: selected.amount,
        message: 'PayOS chưa được cấu hình trên môi trường deploy.',
      });
    }

    const orderCode = Number(String(Date.now()).slice(-10));
    const baseUrl = process.env.APP_URL || `http://localhost:${port}`;
    const checkout = await payos.paymentRequests.create({
      orderCode,
      amount: selected.amount,
      description: `DDHSK-${plan}`.slice(0, 25),
      items: [{ name: `Ding Dong HSK ${selected.label}`, quantity: 1, price: selected.amount }],
      cancelUrl: `${baseUrl}/billing/cancel?orderCode=${orderCode}`,
      returnUrl: `${baseUrl}/billing/success?orderCode=${orderCode}`,
    });

    if (prisma) {
      try {
        await prisma.paymentOrder.create({
          data: {
            email: email || null,
            plan,
            orderCode: String(orderCode),
            checkoutUrl: checkout.checkoutUrl || null,
            amount: selected.amount,
            payload: JSON.stringify(checkout),
          },
        });
      } catch (dbError) {
        console.warn('paymentOrder.create skipped:', dbError instanceof Error ? dbError.message : dbError);
      }
    }

    res.json({
      ok: true,
      mode: 'live',
      amount: selected.amount,
      checkoutUrl: checkout.checkoutUrl || null,
      qrCode: checkout.qrCode || null,
      orderCode,
    });
  } catch (error) {
    res.status(400).json({ ok: false, message: error instanceof Error ? error.message : 'Checkout failed' });
  }
});

app.post('/api/payos/webhook', async (req, res) => {
  try {
    res.json({ ok: true, received: true, payload: req.body });
  } catch (error) {
    res.status(400).json({ ok: false, message: error instanceof Error ? error.message : 'Webhook failed' });
  }
});

app.get('/', (_req, res) => {
  res.json({ ok: true, message: 'Ding Dong HSK backend is running.' });
});

app.listen(port, () => {
  console.log(`ding-dong-hsk-backend running on :${port}`);
});

process.on('SIGINT', async () => {
  if (prisma) await prisma.$disconnect();
  process.exit(0);
});
