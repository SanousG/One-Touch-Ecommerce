import { NextResponse, type NextRequest } from "next/server";
import { restrictedDeployment } from "./lib/deployment";

const SESSION_COOKIES = ["better-auth.session_token", "__Secure-better-auth.session_token"];

/**
 * Comprobación optimista: evita solicitudes obvias sin cookie.
 * La autorización real se hace en el DAL contra la base de datos.
 */
export function proxy(request: NextRequest) {
  if (restrictedDeployment()) return new NextResponse(null, { status: 404, headers: { "cache-control": "no-store" } });
  const path = request.nextUrl.pathname;
  const isProtected = path.startsWith("/dashboard") || path.startsWith("/onboarding");
  if (!isProtected) return NextResponse.next();

  const hasSessionCookie = SESSION_COOKIES.some((name) => request.cookies.has(name));
  if (!hasSessionCookie) {
    const login = new URL("/login", request.url);
    login.searchParams.set("next", path);
    return NextResponse.redirect(login);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static/).*)"],
};
