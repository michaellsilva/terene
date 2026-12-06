// Where people open the app, for the links in the emails. Production sets APP_ORIGIN.
function origin() {
  return (process.env.APP_ORIGIN ?? "http://localhost:3000").replace(
    /\/+$/,
    "",
  );
}

const webserver = {
  origin,
};

export default webserver;
