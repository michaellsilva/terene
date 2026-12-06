import cookies from "#infra/cookies.js";
import {
  ForbiddenError,
  InternalServerError,
  MethodNotAllowedError,
  NotFoundError,
  ServiceError,
  UnauthorizedError,
  ValidationError,
} from "#infra/errors.js";
import authorization from "#models/authorization.js";
import session from "#models/session.js";

function onNoMatchHandler(request, response) {
  const publicErrorObject = new MethodNotAllowedError();
  response.status(publicErrorObject.statusCode).json(publicErrorObject);
}

function onErrorHandler(error, request, response) {
  if (error instanceof ServiceError) {
    console.error(error);
    return response.status(error.statusCode).json(error);
  }

  // A session cookie that no longer works leaves the browser
  if (error instanceof UnauthorizedError) {
    response.setHeader("Set-Cookie", cookies.clearSession());
    return response.status(error.statusCode).json(error);
  }

  if (
    error instanceof NotFoundError ||
    error instanceof ValidationError ||
    error instanceof ForbiddenError
  ) {
    return response.status(error.statusCode).json(error);
  }

  const publicErrorObject = new InternalServerError({ cause: error });
  console.error(publicErrorObject);
  response.status(publicErrorObject.statusCode).json(publicErrorObject);
}

// First middleware of every route: request.context.user is the session's user, or the anonymous
// user when there is no session cookie. A cookie of a session that ended is refused.
async function injectAnonymousOrUser(request, response, next) {
  const token = request.cookies?.[cookies.names.session];

  if (!token) {
    request.context = {
      ...request.context,
      user: authorization.anonymousUser(),
    };
    return next();
  }

  const found = await session.findValidByToken(token);

  if (!found) {
    throw new UnauthorizedError({
      message: "Sua sessão terminou.",
      action: "Faça login de novo.",
    });
  }

  request.context = { ...request.context, ...found, token };
  return next();
}

// Lets the request through only when the user has the feature
function canRequest(feature) {
  return function canRequestMiddleware(request, response, next) {
    assertCan(request.context?.user, feature);
    return next();
  };
}

function assertCan(user, feature, resource) {
  if (!authorization.can(user, feature, resource)) {
    throw new ForbiddenError({
      message: "Você não tem permissão para fazer isto.",
      action: `É preciso a permissão "${feature}". Peça a um administrador do Terene.`,
    });
  }
}

function setSessionCookie(response, token) {
  response.setHeader(
    "Set-Cookie",
    cookies.session(token, session.EXPIRATION_IN_MILLISECONDS / 1000),
  );
}

function clearSessionCookie(response) {
  response.setHeader("Set-Cookie", cookies.clearSession());
}

// For getServerSideProps: without a session, the page sends the person to the login and back. With
// one, the session is pushed on, and `allowed` says whether the user has the page's feature.
async function protectPage({ req, res, resolvedUrl }, feature) {
  const token = req.cookies?.[cookies.names.session];
  const found = token ? await session.findValidByToken(token) : null;

  if (!found) {
    if (token) {
      clearSessionCookie(res);
    }

    return {
      redirect: {
        destination: `/login?${new URLSearchParams({ next: resolvedUrl })}`,
        permanent: false,
      },
    };
  }

  await session.renew(found.session.id);
  setSessionCookie(res, token);

  return {
    user: { username: found.user.username, features: found.user.features },
    allowed: authorization.can(found.user, feature),
  };
}

// getServerSideProps of a screen behind the login. Without the database there is no session to check,
// so the screen gets its empty props and the database error, never its data.
function guardPage(feature, getProps, emptyProps) {
  return async function getServerSideProps(context) {
    let access;

    try {
      access = await protectPage(context, feature);
    } catch (error) {
      if (!(error instanceof ServiceError)) {
        throw error;
      }

      return {
        props: {
          ...emptyProps,
          user: null,
          forbidden: false,
          databaseError: { message: error.message, action: error.action },
        },
      };
    }

    if (access.redirect) {
      return access;
    }

    if (!access.allowed) {
      return { props: { user: access.user, forbidden: true } };
    }

    const result = await getProps(context);

    return result.props
      ? {
          ...result,
          props: { ...result.props, user: access.user, forbidden: false },
        }
      : result;
  };
}

const controller = {
  errorHandlers: {
    onNoMatch: onNoMatchHandler,
    onError: onErrorHandler,
  },
  injectAnonymousOrUser,
  canRequest,
  assertCan,
  setSessionCookie,
  clearSessionCookie,
  protectPage,
  guardPage,
};

export default controller;
