export function getPromotionClassRank(className: string): number | null {
  const normalized = className
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s._-]+/g, ' ');
  const numberedClass = normalized.match(/^(?:(?:class|grade|year|standard|std|form|gr|yr)\s*)?(\d+)/);
  if (numberedClass) return Number(numberedClass[1]);
  if (/^(?:nursery|nur)(?:\s|$)/.test(normalized)) return -3;
  if (/^(?:kg|kindergarten)(?:\s|$)/.test(normalized)) return -2;
  if (/^(?:pre primary|preprimary|prep|pp)(?:\s|$)/.test(normalized)) return -1;
  return null;
}

export function isBackwardPromotion(sourceClass: string, destinationClass: string): boolean {
  const sourceRank = getPromotionClassRank(sourceClass);
  const destinationRank = getPromotionClassRank(destinationClass);
  return sourceRank !== null && destinationRank !== null && destinationRank < sourceRank;
}
