import { NextResponse } from 'next/server';
import { checkAccess } from './lib/security/access.js';

export function middleware(request) {
  const access = checkAccess({
    method: request.method,
    pathname: request.nextUrl.pathname,
    headers: request.headers,
  });
  if (access.allowed) return NextResponse.next();

  return NextResponse.json(
    { error: access.message },
    { status: access.status, headers: access.headers },
  );
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
