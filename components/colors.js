// White on the dark colors, ink on the light ones, for a number written over a colored bar
export function inkOn(color) {
  const [red, green, blue] = [1, 3, 5].map((start) =>
    parseInt(color.slice(start, start + 2), 16),
  );

  return 0.299 * red + 0.587 * green + 0.114 * blue < 150
    ? "#ffffff"
    : "#191919";
}
