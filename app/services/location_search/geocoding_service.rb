# frozen_string_literal: true

module LocationSearch
  class GeocodingService
    MAX_RESULTS = 10
    # Photon's location_bias_scale: 0 ranks by distance only, 1 by prominence only.
    # Measured: at 0.2 "München" searched from Berlin gave streets in Berlin,
    # at 1 a supermarket chain came back from the other end of the country.
    BIAS_SCALE = 0.5

    # near: [lat, lon] to rank results around, e.g. what the map shows
    def initialize(query, user:, near: nil)
      @query = query
      @user = user
      @near = near
    end

    def search
      return [] if query.blank?

      perform_geocoding_search(query)
    rescue StandardError => e
      Rails.logger.error "Geocoding search failed for query '#{query}': #{e.message}"
      []
    end

    def provider_name
      Geocoding::Config.for(@user).provider_display_name
    end

    private

    attr_reader :query, :near

    def perform_geocoding_search(query)
      results = Geocoding::Search.call(user: @user, query: query, **search_options,
                                       max_wait: Geocoding::RateLimiter::MAX_INTERACTIVE_WAIT,
                                       fallback_to_default: true)
      return [] if results.blank?

      normalize_geocoding_results(results)
    end

    def search_options
      return { limit: MAX_RESULTS } unless near && valid_coordinates?(*near)

      { limit: MAX_RESULTS, bias: { latitude: near[0], longitude: near[1], scale: BIAS_SCALE } }
    end

    def normalize_geocoding_results(results)
      normalized_results = results.filter_map do |result|
        lat = result.latitude.to_f
        lon = result.longitude.to_f

        next unless valid_coordinates?(lat, lon)

        props = result.data&.dig('properties') || {}
        {
          lat: lat,
          lon: lon,
          name: props['name'].presence || result.address&.split(',')&.first || 'Unknown location',
          address: result.address || '',
          type: props['osm_value'] || result.data&.dig('type') || result.data&.dig('class') || 'place',
          osm_type: props['osm_type'],
          osm_id: props['osm_id'],
          provider_data: {
            osm_id: props['osm_id'] || result.data&.dig('osm_id'),
            place_rank: result.data&.dig('place_rank'),
            importance: result.data&.dig('importance')
          }
        }
      end

      deduplicate_results(normalized_results)
    end

    def deduplicate_results(results)
      deduplicated = []

      results.each do |result|
        # Check if there's already a result within 100m
        duplicate = deduplicated.find do |existing|
          distance = calculate_distance_in_meters(
            result[:lat], result[:lon],
            existing[:lat], existing[:lon]
          )
          distance < 100 # meters
        end

        deduplicated << result unless duplicate
      end

      deduplicated
    end

    def calculate_distance_in_meters(lat1, lon1, lat2, lon2)
      # Use Geocoder's distance calculation (same as in Distanceable concern)
      distance_km = Geocoder::Calculations.distance_between(
        [lat1, lon1],
        [lat2, lon2],
        units: :km
      )

      # Convert to meters and handle potential nil/invalid results
      return 0 unless distance_km.is_a?(Numeric) && distance_km.finite?

      distance_km * 1000 # Convert km to meters
    end

    def valid_coordinates?(lat, lon)
      lat.between?(-90, 90) && lon.between?(-180, 180)
    end
  end
end
