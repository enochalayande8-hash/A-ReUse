import { User } from '../types';
import { formatCo2eRangeNumbers, resolveUserCo2eGramsRange } from './impactUtils';

export interface AchievementCardOptions {
  user: User;
  headline: string;
  subtitle: string;
  highlightBadge?: string;
  challengeTitle?: string;
  earnedBadgesCount?: number;
  streakCount?: number;
  dateLabel?: string;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines = 2
): string[] {
  const words = text.trim().split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines;
}

async function loadCorsImage(url?: string): Promise<HTMLImageElement | null> {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = setTimeout(() => resolve(null), 3500);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    img.src = url;
  });
}

export async function generateAchievementCardPng(
  options: AchievementCardOptions
): Promise<{ dataUrl: string; blob: Blob }> {
  const {
    user,
    headline,
    subtitle,
    highlightBadge,
    challengeTitle,
    earnedBadgesCount,
    streakCount,
    dateLabel,
  } = options;

  const width = 1080;
  const height = 640;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Unable to initialize canvas rendering.');
  }

  // Outer warm cream surface (#fbf7ed)
  ctx.fillStyle = '#fbf7ed';
  ctx.fillRect(0, 0, width, height);

  // Subtle decorative border card (#fffdf8 with #e2a72e gold trim)
  drawRoundedRect(ctx, 28, 28, width - 56, height - 56, 32);
  ctx.fillStyle = '#fffdf8';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#e2a72e';
  ctx.stroke();

  // Top dark espresso band (#40281d)
  drawRoundedRect(ctx, 48, 48, width - 96, 112, 24);
  ctx.fillStyle = '#40281d';
  ctx.fill();

  ctx.fillStyle = '#e2a72e';
  ctx.font = 'bold 18px Georgia, serif';
  ctx.fillText('AWARENESS GLOBAL MOVEMENT • A-REUSE', 78, 92);

  ctx.fillStyle = '#fffdf8';
  ctx.font = 'bold 30px Georgia, serif';
  ctx.fillText('Verified Environmental Achievement', 78, 134);

  // Right date pill inside top banner
  const stamp = dateLabel || new Date().toLocaleDateString(undefined, { dateStyle: 'medium' });
  ctx.fillStyle = '#f4df9e';
  ctx.font = 'bold 18px system-ui, sans-serif';
  const dateWidth = ctx.measureText(stamp).width;
  ctx.fillText(stamp, width - 82 - dateWidth, 112);

  // Member avatar & identity row
  const avatarX = 78;
  const avatarY = 192;
  const avatarSize = 96;
  const loadedAvatar = await loadCorsImage(user.profileImageUrl || user.avatarUrl);

  ctx.save();
  drawRoundedRect(ctx, avatarX, avatarY, avatarSize, avatarSize, 24);
  ctx.clip();
  if (loadedAvatar) {
    ctx.drawImage(loadedAvatar, avatarX, avatarY, avatarSize, avatarSize);
  } else {
    ctx.fillStyle = '#f4df9e';
    ctx.fillRect(avatarX, avatarY, avatarSize, avatarSize);
    const initials = (user.fullName || 'M')
      .split(' ')
      .map((s) => s[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();
    ctx.fillStyle = '#40281d';
    ctx.font = 'bold 36px Georgia, serif';
    const iw = ctx.measureText(initials).width;
    ctx.fillText(initials, avatarX + (avatarSize - iw) / 2, avatarY + 60);
  }
  ctx.restore();

  drawRoundedRect(ctx, avatarX, avatarY, avatarSize, avatarSize, 24);
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#e2a72e';
  ctx.stroke();

  // Member name & category
  ctx.fillStyle = '#40281d';
  ctx.font = 'bold 34px Georgia, serif';
  ctx.fillText(user.fullName || 'Movement Gamechanger', 194, 232);

  ctx.fillStyle = '#5c463b';
  ctx.font = '600 20px system-ui, sans-serif';
  const categoryLine = [
    user.membershipCategory || 'Registered Member',
    highlightBadge || (earnedBadgesCount ? `${earnedBadgesCount} Earned Badges` : null),
    streakCount && streakCount >= 2 ? `${streakCount}-Action Streak` : null,
  ]
    .filter(Boolean)
    .join('  •  ');
  ctx.fillText(categoryLine, 194, 268);

  // Achievement Headline & Subtitle
  ctx.fillStyle = '#46705b';
  ctx.font = 'bold 28px Georgia, serif';
  const headlineLines = wrapTextLines(ctx, headline, width - 160, 2);
  headlineLines.forEach((line, i) => {
    ctx.fillText(line, 78, 336 + i * 36);
  });

  ctx.fillStyle = '#5c463b';
  ctx.font = '20px system-ui, sans-serif';
  const subtitleLines = wrapTextLines(
    ctx,
    challengeTitle ? `${subtitle} (${challengeTitle})` : subtitle,
    width - 160,
    2
  );
  const subStartY = 336 + headlineLines.length * 36 + 6;
  subtitleLines.forEach((line, i) => {
    ctx.fillText(line, 78, subStartY + i * 28);
  });

  // 4-Metric Brand Cards
  const cards = [
    {
      label: 'VERIFIED POINTS',
      value: String(user.verifiedPoints || 0),
      bg: '#f4df9e',
      border: '#e8ce82',
      accent: '#694c03',
    },
    {
      label: 'BAGS AVOIDED',
      value: String(user.verifiedBagsAvoided || 0),
      bg: '#f3ddd2',
      border: '#e8cbbe',
      accent: '#7e3d1b',
    },
    {
      label: 'REUSABLE TRIPS',
      value: String(user.verifiedReusableBagUses || 0),
      bg: '#dce8d8',
      border: '#c4d9bf',
      accent: '#365646',
    },
    {
      label: 'CO2E OFFSET (KG)',
      value: (() => {
        const range = resolveUserCo2eGramsRange(user);
        return formatCo2eRangeNumbers(range.co2eMinGrams, range.co2eMaxGrams);
      })(),
      bg: '#e8e1ef',
      border: '#d6cde0',
      accent: '#4d3a68',
    },
  ];

  const cardY = 446;
  const cardW = 216;
  const cardH = 104;
  const gap = 22;

  cards.forEach((c, idx) => {
    const cx = 78 + idx * (cardW + gap);
    drawRoundedRect(ctx, cx, cardY, cardW, cardH, 20);
    ctx.fillStyle = c.bg;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = c.border;
    ctx.stroke();

    ctx.fillStyle = c.accent;
    ctx.font = 'bold 14px system-ui, sans-serif';
    ctx.fillText(c.label, cx + 18, cardY + 34);

    ctx.fillStyle = '#40281d';
    ctx.font = 'bold 34px Georgia, serif';
    ctx.fillText(c.value, cx + 18, cardY + 80);
  });

  // Footer slogan
  ctx.fillStyle = '#78675e';
  ctx.font = 'italic 16px Georgia, serif';
  ctx.fillText('Educate. Unite. Act. • Verified Impact Record on A-ReUse', 78, 584);

  const dataUrl = canvas.toDataURL('image/png');
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('Failed to render PNG achievement card.'));
    }, 'image/png');
  });

  return { dataUrl, blob };
}
