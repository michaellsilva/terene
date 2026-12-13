// When the contracts a page shows were read. A reading of the launch round takes in the cities it did not
// read as the reading before saw them, each with the time it was read (cities[].read_at): the position of
// one city is its own time, and of several cities the oldest of their times. No database: the pages use
// it too.
function positionOf(reading, inView = () => true) {
  if (!reading) {
    return null;
  }

  const finishedAt = new Date(reading.finished_at);
  const times = (reading.cities ?? [])
    .filter(inView)
    .map((city) => (city.read_at ? new Date(city.read_at) : finishedAt));
  const oldest = times.reduce(
    (first, second) => (second < first ? second : first),
    times[0] ?? finishedAt,
  );

  return oldest.toISOString();
}

const readingPosition = {
  positionOf,
};

export default readingPosition;
