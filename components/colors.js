// White on the dark colors, ink on the light ones, for a number written over a colored bar
export function inkOn(color) {
  const [red, green, blue] = [1, 3, 5].map((start) =>
    parseInt(color.slice(start, start + 2), 16),
  );

  return 0.299 * red + 0.587 * green + 0.114 * blue < 150
    ? "#ffffff"
    : "#191919";
}

// The background of a card filled with a status color and written in white: the color itself when white
// reads well on it (a contrast of 4.5:1, the WCAG AA for small text), or the same color darker until it
// does. The dots and the bars keep the color of the status.
export function fillUnderWhite(color) {
  const channels = [1, 3, 5].map((start) =>
    parseInt(color.slice(start, start + 2), 16),
  );

  for (let step = 0; step < 50; step += 1) {
    const shade = channels.map((channel) =>
      Math.round(channel * (1 - step / 50)),
    );

    if (1.05 / (luminance(shade) + 0.05) >= 4.5) {
      return `#${shade.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
    }
  }

  return "#000000";
}

// The relative luminance of a color, as WCAG measures it
function luminance(channels) {
  const [red, green, blue] = channels.map((channel) => {
    const value = channel / 255;

    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });

  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}
