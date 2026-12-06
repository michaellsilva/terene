import { stringifySetCookie } from "cookie";

const SESSION = "session_id";

// HttpOnly keeps the token away from the page's scripts; Lax keeps other sites from sending it in a
// POST, PATCH or DELETE
function attributes() {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
  };
}

function session(token, maxAgeInSeconds) {
  return stringifySetCookie({
    name: SESSION,
    value: token,
    maxAge: maxAgeInSeconds,
    ...attributes(),
  });
}

function clearSession() {
  return stringifySetCookie({
    name: SESSION,
    value: "invalid",
    maxAge: -1,
    ...attributes(),
  });
}

const cookies = {
  names: { session: SESSION },
  session,
  clearSession,
};

export default cookies;
