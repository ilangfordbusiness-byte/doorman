import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/data";
import { getImpersonation } from "@/lib/impersonation";

const KEY = ["passwordRequired"];

// Whether the signed-in account still has to choose a password (its email was
// confirmed away from where the sign-up started; see lib/signupBinding.js).
// Never true for Google or Apple sign-ins, or while an admin acts as a user.
export function usePasswordRequired(isAuthenticated) {
  const queryClient = useQueryClient();
  const enabled = !!isAuthenticated && !getImpersonation();
  const { data } = useQuery({
    queryKey: KEY,
    queryFn: () => api.auth.passwordRequired(),
    enabled,
    staleTime: Infinity,
  });
  return {
    required: enabled && data === true,
    done: () => queryClient.setQueryData(KEY, false),
  };
}
