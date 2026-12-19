package dev.wanderingos.flink;

/**
 * Great-circle distance (haversine) on the mean-radius sphere. Stay ids depend on these distances,
 * so they use {@link StrictMath}, which gives the same bits on every JVM and processor.
 */
public final class Geo {

    /** IUGG mean Earth radius in metres. */
    public static final double EARTH_RADIUS_M = 6_371_008.8;

    private Geo() {}

    public static double haversineMeters(double lat1, double lon1, double lat2, double lon2) {
        double phi1 = Math.toRadians(lat1);
        double phi2 = Math.toRadians(lat2);
        double sinHalfPhi = StrictMath.sin(Math.toRadians(lat2 - lat1) / 2);
        double sinHalfLambda = StrictMath.sin(Math.toRadians(lon2 - lon1) / 2);
        double a = sinHalfPhi * sinHalfPhi
                + StrictMath.cos(phi1) * StrictMath.cos(phi2) * sinHalfLambda * sinHalfLambda;
        return 2 * EARTH_RADIUS_M * StrictMath.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }
}
