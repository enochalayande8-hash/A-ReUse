import React from 'react';

interface FormattedDescriptionProps {
  text?: string;
  className?: string;
}

type Block =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: { num: string; text: string }[] }
  | { type: 'paragraph'; lines: string[] };

/**
 * Safely renders formatted challenge descriptions using native React elements:
 * supports paragraph breaks, headings (#/##/### or Title:), bullet points,
 * numbered lists, and preserved line breaks without compressing into one paragraph.
 */
export const FormattedDescription: React.FC<FormattedDescriptionProps> = ({
  text = '',
  className = '',
}) => {
  const normalized = (text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return null;

  const rawLines = normalized.split('\n');
  const blocks: Block[] = [];

  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Markdown headings (#, ##, ###)
    const mdHeading = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (mdHeading) {
      const level = Math.min(3, mdHeading[1].length) as 1 | 2 | 3;
      blocks.push({ type: 'heading', level, text: mdHeading[2].trim() });
      i++;
      continue;
    }

    // Bullet list items (- , * , • )
    if (/^([-*•])\s+(.+)$/.test(trimmed)) {
      const items: string[] = [];
      while (i < rawLines.length) {
        const cur = rawLines[i].trim();
        const m = cur.match(/^([-*•])\s+(.+)$/);
        if (!m) break;
        items.push(m[2].trim());
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Numbered list items (1. , 1) )
    if (/^(\d+)[.)]\s+(.+)$/.test(trimmed)) {
      const items: { num: string; text: string }[] = [];
      while (i < rawLines.length) {
        const cur = rawLines[i].trim();
        const m = cur.match(/^(\d+)[.)]\s+(.+)$/);
        if (!m) break;
        items.push({ num: m[1], text: m[2].trim() });
        i++;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Standalone colon heading (short label ending with ':' followed by non-empty content or blank line)
    const isShortHeading =
      trimmed.endsWith(':') &&
      trimmed.length <= 72 &&
      !trimmed.includes('http://') &&
      !trimmed.includes('https://');
    if (isShortHeading) {
      blocks.push({ type: 'heading', level: 3, text: trimmed });
      i++;
      continue;
    }

    // Regular paragraph (preserve single line breaks inside paragraph until blank line or structural block)
    const pLines: string[] = [];
    while (i < rawLines.length) {
      const curRaw = rawLines[i];
      const cur = curRaw.trim();
      if (!cur) break;
      if (
        /^(#{1,3})\s+/.test(cur) ||
        /^([-*•])\s+/.test(cur) ||
        /^(\d+)[.)]\s+/.test(cur) ||
        (cur.endsWith(':') && cur.length <= 72 && !cur.includes('http'))
      ) {
        break;
      }
      pLines.push(curRaw.trimEnd());
      i++;
    }
    if (pLines.length > 0) {
      blocks.push({ type: 'paragraph', lines: pLines });
    }
  }

  return (
    <div className={`space-y-2.5 text-[#5c463b] leading-relaxed ${className}`}>
      {blocks.map((block, idx) => {
        if (block.type === 'heading') {
          if (block.level === 1) {
            return (
              <h3 key={idx} className="font-serif-heading text-base font-bold text-[#40281d] pt-1">
                {block.text}
              </h3>
            );
          }
          if (block.level === 2) {
            return (
              <h4 key={idx} className="font-serif-heading text-sm font-bold text-[#40281d] pt-1">
                {block.text}
              </h4>
            );
          }
          return (
            <h5 key={idx} className="text-xs font-bold uppercase tracking-wider text-[#40281d] pt-1">
              {block.text}
            </h5>
          );
        }

        if (block.type === 'ul') {
          return (
            <ul key={idx} className="space-y-1.5 pl-4 list-disc marker:text-[#8b6508]">
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx} className="text-xs sm:text-sm leading-relaxed">
                  {item}
                </li>
              ))}
            </ul>
          );
        }

        if (block.type === 'ol') {
          return (
            <ol key={idx} className="space-y-1.5 pl-5 list-decimal marker:font-bold marker:text-[#40281d]">
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx} value={Number(item.num) || itemIdx + 1} className="text-xs sm:text-sm leading-relaxed pl-1">
                  {item.text}
                </li>
              ))}
            </ol>
          );
        }

        return (
          <p key={idx} className="text-xs sm:text-sm leading-relaxed whitespace-pre-line">
            {block.lines.join('\n')}
          </p>
        );
      })}
    </div>
  );
};
