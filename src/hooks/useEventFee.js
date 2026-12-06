import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/data";
import { effectiveFee, FALLBACK_FEE_DEFAULTS } from "@/lib/fees";

export const FEE_DEFAULTS_QUERY_KEY = ["feeDefaults"];

// The default platform fee from app_config, shared by every page through one
// cached read. Until it has loaded, or if the read fails or the database does
// not have the fee columns yet, the seeded values are returned, so a page
// always has a fee to show. `loading` is true only during the first read.
export function useFeeDefaults() {
  const { data, isLoading } = useQuery({
    queryKey: FEE_DEFAULTS_QUERY_KEY,
    queryFn: () => api.appConfig.feeDefaults(),
    staleTime: 60 * 1000,
    retry: 1,
  });
  return { defaults: data || FALLBACK_FEE_DEFAULTS, loading: isLoading };
}

// The fee for one event ({ currency, fee_percent, fee_fixed_minor }): its own
// override where an admin set one, else the default. This is how a page gets
// the fee; pass the result to the helpers in lib/fees.js.
export function useEventFee(event) {
  const { defaults, loading } = useFeeDefaults();
  const currency = event?.currency;
  const feePercent = event?.fee_percent;
  const feeFixedMinor = event?.fee_fixed_minor;
  const fee = useMemo(
    () => effectiveFee({ currency, fee_percent: feePercent, fee_fixed_minor: feeFixedMinor }, defaults),
    [currency, feePercent, feeFixedMinor, defaults],
  );
  return { fee, loading };
}
