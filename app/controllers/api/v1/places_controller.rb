# frozen_string_literal: true

module Api
  module V1
    class PlacesController < ApiController
      CO_LOCATED_THRESHOLD_METERS = 50

      wrap_parameters :place, include: %i[name latitude longitude source note visit_radius geofence archived tag_ids]

      before_action :set_place, only: %i[show update destroy]

      def index
        # vicquick fork: name search for the map search bar — match the user's
        # own SAVED (tagged) places like Home/Work/Starred, not the thousands of
        # untagged auto-visit places.
        if params[:q].present?
          term = ActiveRecord::Base.sanitize_sql_like(params[:q].to_s.strip)
          places = current_api_user.places.includes(:tags, :active_visits).tagged.not_archived
                                   .where('places.name ILIKE ?', "%#{term}%").limit(8)
          return render json: places.map { |place| serialize_place(place) }
        end

        @places = current_api_user.places.includes(:tags, :active_visits)

        if params[:tag_ids].present?
          tag_ids = Array(params[:tag_ids])

          # Separate numeric tag IDs from "untagged"
          numeric_tag_ids = tag_ids.reject { |id| id == 'untagged' }.map(&:to_i)
          include_untagged = tag_ids.include?('untagged')

          if numeric_tag_ids.any? && include_untagged
            # Both tagged and untagged: use OR logic to preserve eager loading
            tagged_ids = current_api_user.places.with_tags(numeric_tag_ids).pluck(:id)
            untagged_ids = current_api_user.places.without_tags.pluck(:id)
            combined_ids = (tagged_ids + untagged_ids).uniq
            @places = current_api_user.places.includes(:tags, :active_visits).where(id: combined_ids)
          elsif numeric_tag_ids.any?
            # Only tagged places with ANY of the selected tags (OR logic)
            @places = @places.with_tags(numeric_tag_ids)
          elsif include_untagged
            # Only untagged places
            @places = @places.without_tags
          end
        end

        @places =
          case params[:filter]
          when 'all'       then @places
          when 'archived'  then @places.archived
          when 'manual'    then @places.manual.not_archived
          when 'confirmed' then @places.linked_to_confirmed_visits(current_api_user).not_archived
          when 'unconfirmed' then @places.unconfirmed_for(current_api_user)
          when 'tagged' then @places.tagged.not_archived
          else @places.map_visible(current_api_user)
          end

        @places = map_read_masker.mask_places(@places)

        # Support pagination (defaults to page 1 with all results if no page param)
        page = params[:page].presence || 1
        per_page = [params[:per_page]&.to_i || 100, 500].min

        # Apply pagination only if page param is explicitly provided
        @places = @places.page(page).per(per_page) if params[:page].present?

        # Always set pagination headers for consistency
        if @places.respond_to?(:current_page)
          # Paginated collection
          set_pagination_headers(@places, with_total: true)
        else
          # Non-paginated collection - treat as single page with all results
          total = @places.count
          response.set_header('X-Current-Page', '1')
          response.set_header('X-Total-Pages', '1')
          response.set_header('X-Total-Count', total.to_s)
        end

        render json: @places.map { |place| serialize_place(place) }
      end

      def show
        render json: serialize_place(@place)
      end

      def create
        # vicquick fork: dedupe — reuse an existing place at ~the same spot with
        # the same name instead of creating duplicates on repeated Save/tag.
        lat = place_params[:latitude].to_f
        lon = place_params[:longitude].to_f
        existing = current_api_user.places
                                   .where(name: place_params[:name])
                                   .where('ABS(latitude - ?) < 0.0006 AND ABS(longitude - ?) < 0.001', lat, lon)
                                   .first
        if existing
          @place = existing
          set_tags if params.dig(:place, :tag_ids) # categories are exclusive
          @place = current_api_user.places.includes(:tags, :visits).find(@place.id)
          return render json: serialize_place(@place), status: :ok
        end

        @place = current_api_user.places.build(place_params.except(:tag_ids))
        @place.user_named = true
        @place.reattribute_suggested_visits_on_create = true

        if @place.save
          add_tags if tag_ids.present?
          @place = current_api_user.places.includes(:tags, :active_visits).find(@place.id)

          render json: serialize_place(@place), status: :created
        else
          render json: { errors: @place.errors.full_messages }, status: :unprocessable_entity
        end
      end

      def update
        if @place.update(place_params)
          set_tags if params[:place][:tag_ids]
          @place = current_api_user.places.includes(:tags, :active_visits).find(@place.id)

          render json: serialize_place(@place)
        else
          render json: { errors: @place.errors.full_messages }, status: :unprocessable_entity
        end
      end

      def destroy
        Places::Destroy.new(user: current_api_user, place: @place).call

        head :no_content
      end

      def nearby
        unless params[:latitude].present? && params[:longitude].present?
          return render json: { error: I18n.t('controllers.api.v1.places.latitude_and_longitude_are_required') },
                        status: :bad_request
        end

        results = Places::NearbySearch.new(
          user: current_api_user,
          latitude: params[:latitude].to_f,
          longitude: params[:longitude].to_f,
          radius: params[:radius]&.to_f || 0.5,
          limit: params[:limit]&.to_i || 10
        ).call

        render json: { places: results }
      end

      def search
        unless params[:lat].present? && params[:lon].present?
          return render json: { error: I18n.t('controllers.api.v1.places.lat_and_lon_are_required') },
                        status: :bad_request
        end

        lat = params[:lat].to_f
        lon = params[:lon].to_f
        unless lat.between?(-90, 90) && lon.between?(-180, 180)
          return render json: { error: I18n.t('controllers.api.v1.places.invalid_coordinates') }, status: :bad_request
        end

        radius = [[params[:radius]&.to_f || 1.0, 0.01].max, 5.0].min
        limit = [[params[:limit]&.to_i || 10, 1].max, 50].min
        query = params[:q].to_s.strip

        external_search =
          if query.length >= 2
            Places::Search.new(user: current_api_user, query: query, latitude: lat, longitude: lon,
                               radius: radius, limit: limit)
          else
            Places::NearbySearch.new(user: current_api_user, latitude: lat, longitude: lon,
                                     radius: radius, limit: limit, cache: true)
          end
        external_places = external_search.call

        user_places = Places::UserSearch.new(
          user: current_api_user, latitude: lat, longitude: lon, radius: radius, limit: limit, query: query
        ).call
        user_places_by_name = user_places.group_by { |place| place[:name].to_s.strip.downcase }
        external_places.reject! do |place|
          co_located_saved_place?(place, user_places_by_name)
        end
        places = (user_places + external_places)
                 .sort_by { |place| distance_from_query(place, lat, lon) }
                 .first(limit)

        areas = Areas::Nearby.new(
          user: current_api_user, latitude: lat, longitude: lon, radius: radius, query: query
        ).call

        forward_search_unavailable = external_search.is_a?(Places::Search) &&
                                     external_search.forward_search_unavailable?

        render json: { places: places, areas: areas, throttled: external_search.throttled?,
                       forward_search_unavailable: forward_search_unavailable }
      end

      private

      def distance_from_query(place, latitude, longitude)
        return Float::INFINITY if place[:latitude].nil? || place[:longitude].nil?

        distance = Geocoder::Calculations.distance_between(
          [latitude, longitude],
          [place[:latitude], place[:longitude]],
          units: :km
        )
        distance.is_a?(Numeric) && distance.finite? ? distance : Float::INFINITY
      end

      def co_located_saved_place?(external, user_places_by_name)
        return false if external[:latitude].nil? || external[:longitude].nil?

        matches = user_places_by_name[external[:name].to_s.strip.downcase]
        return false if matches.blank?

        matches.any? do |place|
          next false if place[:latitude].nil? || place[:longitude].nil?

          distance = Geocoder::Calculations.distance_between(
            [external[:latitude], external[:longitude]],
            [place[:latitude], place[:longitude]],
            units: :km
          )
          distance.is_a?(Numeric) && distance.finite? && (distance * 1000) <= CO_LOCATED_THRESHOLD_METERS
        end
      end

      def set_place
        @place = current_api_user.places.includes(:tags, :active_visits).find(params[:id])
      end

      def place_params
        params.require(:place).permit(
          :name, :latitude, :longitude, :source, :note, :visit_radius, :geofence, :archived, tag_ids: []
        )
      end

      def tag_ids
        ids = params.dig(:place, :tag_ids)
        Array(ids).compact
      end

      def add_tags
        tags = current_api_user.tags.where(id: tag_ids)
        new_tags = tags.to_a - @place.tags.to_a
        @place.tags << new_tags if new_tags.any?
      end

      def set_tags
        tags = current_api_user.tags.where(id: tag_ids)
        @place.tags = tags
      end

      # vicquick fork: tags hidden from the map (their places drop off unless
      # also tagged something meaningful) + priority so Home/Work win the
      # colour/badge over generic tags like Starred.
      MAP_HIDDEN_TAGS = ['Default list'].freeze
      MAP_TAG_PRIORITY = { 'Home' => 0, 'Work' => 1, 'Favourite' => 2 }.freeze

      def serialize_place(place)
        tags = place.tags.to_a
                    .reject { |t| MAP_HIDDEN_TAGS.include?(t.name) }
                    .sort_by { |t| MAP_TAG_PRIORITY.fetch(t.name, 10) }
        primary = tags.first
        {
          id: place.id,
          name: place.name,
          latitude: place.lat,
          longitude: place.lon,
          source: place.source,
          note: place.note,
          visit_radius: place.visit_radius,
          geofence: place.geofence,
          # vicquick fork: `primary` is the priority-sorted tag (Home/Work beat
          # Starred), not tags.first — drives map pin colour.
          icon: primary&.icon,
          # nil colour for places with no shown tag -> filtered off the map.
          color: primary&.color,
          visits_count: place.active_visits.size,
          name_locked: place.name_locked?,
          archived: place.archived?,
          created_at: place.created_at,
          tags: tags.map do |tag|
            {
              id: tag.id,
              name: tag.name,
              icon: tag.icon,
              color: tag.color,
              privacy_radius_meters: tag.privacy_radius_meters
            }
          end
        }
      end
    end
  end
end
