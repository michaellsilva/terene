import { stringifySetCookie } from "cookie";

const SESSION = "session_id";
const LOGIN_STATE = "login_state";

// Only the Google login routes need the login state, so the browser sends it nowhere else
const LOGIN_STATE_PATH = "/api/v1/sessions/google";

function attributes() {
  return {
    httpOnly: true,
    // Lax lets the cookie through on the redirect back from Google and blocks cross-site POST/PATCH/DELETE
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
  };
}

function session(token, maxAge) {
  return stringifySetCookie({
    name: SESSION,
    value: token,
    path: "/",
    maxAge,
    ...attributes(),
  });
}

function clearSession() {
  return stringifySetCookie({
    name: SESSION,
    value: "",
    path: "/",
    maxAge: 0,
    ...attributes(),
  });
}

function loginState(state, maxAge) {
  return stringifySetCookie({
    name: LOGIN_STATE,
    value: state,
    path: LOGIN_STATE_PATH,
    maxAge,
    ...attributes(),
  });
}

function clearLoginState() {
  return stringifySetCookie({
    name: LOGIN_STATE,
    value: "",
    path: LOGIN_STATE_PATH,
    maxAge: 0,
    ...attributes(),
  });
}

const cookies = {
  names: {
    session: SESSION,
    loginState: LOGIN_STATE,
  },
  session,
  clearSession,
  loginState,
  clearLoginState,
};

export default cookies;
