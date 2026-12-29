/**
 * Pure helper functions for grid virtualization calculations.
 */

export function calculateColumnCount(containerWidth, minColumnWidth = 180, gap = 20) {
  if (!containerWidth || containerWidth <= 0) return 1;
  const safeMinWidth = Math.max(80, minColumnWidth);
  const safeGap = Math.max(0, gap);
  const cols = Math.floor((containerWidth + safeGap) / (safeMinWidth + safeGap));
  return Math.max(1, cols);
}

export function calculateTotalHeight(totalItems, columns, rowHeight, gap = 20) {
  if (!totalItems || totalItems <= 0 || !columns || columns <= 0) return 0;
  const totalRows = Math.ceil(totalItems / columns);
  const safeRowHeight = Math.max(1, rowHeight);
  const safeGap = Math.max(0, gap);
  return totalRows * safeRowHeight + Math.max(0, totalRows - 1) * safeGap;
}

export function computeVirtualSlice({
  totalItems = 0,
  columns = 1,
  rowHeight = 280,
  gap = 20,
  scrollTop = 0,
  viewportHeight = 800,
  containerTop = 0,
  overscanRows = 2,
}) {
  if (!totalItems || totalItems <= 0) {
    return {
      startRow: 0,
      endRow: 0,
      startIndex: 0,
      endIndex: 0,
      totalRows: 0,
      totalHeight: 0,
      topOffset: 0,
    };
  }

  const safeColumns = Math.max(1, columns);
  const safeRowHeight = Math.max(1, rowHeight);
  const safeGap = Math.max(0, gap);
  const rowHeightWithGap = safeRowHeight + safeGap;
  const totalRows = Math.ceil(totalItems / safeColumns);
  const totalHeight = calculateTotalHeight(totalItems, safeColumns, safeRowHeight, safeGap);

  // Position of scroll relative to grid container top
  const relativeScrollTop = Math.max(0, scrollTop - containerTop);

  const rawStartRow = Math.floor((relativeScrollTop - overscanRows * rowHeightWithGap) / rowHeightWithGap);
  const startRow = Math.max(0, rawStartRow);

  const rawEndRow = Math.ceil((relativeScrollTop + viewportHeight + overscanRows * rowHeightWithGap) / rowHeightWithGap);
  const endRow = Math.min(totalRows - 1, Math.max(startRow, rawEndRow));

  const startIndex = startRow * safeColumns;
  const endIndex = Math.min(totalItems, (endRow + 1) * safeColumns);
  const topOffset = startRow * rowHeightWithGap;

  return {
    startRow,
    endRow,
    startIndex,
    endIndex,
    totalRows,
    totalHeight,
    topOffset,
  };
}

/**
 * The items to mount, in order: the slice, and the one that has the keyboard even when it is far outside. That one is
 * mounted with the one before and after it, where Tab goes next, not with every row in between.
 */
export function mountedIndexes({ startIndex, endIndex }, focusedIndex = -1, totalItems = Infinity) {
  const indexes = Array.from({ length: endIndex - startIndex }, (_, i) => startIndex + i);
  if (focusedIndex < 0) return indexes;
  const around = [focusedIndex - 1, focusedIndex, focusedIndex + 1].filter(index => index >= 0 && index < totalItems);
  return [...around.filter(index => index < startIndex), ...indexes, ...around.filter(index => index >= endIndex)];
}
