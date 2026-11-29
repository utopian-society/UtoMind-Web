export type WorkspaceRequest = (path: string, init: RequestInit) => Promise<Response>;

export function requestWorkspace(request: WorkspaceRequest, path: string, init?: RequestInit): Promise<Response> {
  return request(path, {
    ...init,
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
  });
}
