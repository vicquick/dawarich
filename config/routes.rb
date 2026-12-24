# frozen_string_literal: true

require 'sidekiq/web'

Rails.application.routes.draw do
  # vicquick fork: dynamic "topo" basemap style (Mapy.com outdoor behind an ENV
  # key, CyclOSM fallback). Replaces the static public/.../topo.json.
  get 'maps_maplibre/styles/mapy', to: 'map_styles#topo', defaults: { format: 'json' }

  mount ActionCable.server => '/cable'
  post '/csp-reports', to: Dawarich::CspReports, format: false
  mount Rswag::Api::Engine => '/api-docs'
  mount Rswag::Ui::Engine => '/api-docs'

  unless DawarichSettings.self_hosted?
    Sidekiq::Web.use(Rack::Auth::Basic) do |username, password|
      ActiveSupport::SecurityUtils.secure_compare(
        ::Digest::SHA256.hexdigest(username),
        ::Digest::SHA256.hexdigest(ENV['SIDEKIQ_USERNAME'])
      ) &
        ActiveSupport::SecurityUtils.secure_compare(
          ::Digest::SHA256.hexdigest(password),
          ::Digest::SHA256.hexdigest(ENV['SIDEKIQ_PASSWORD'])
        )
    end
  end

  authenticate :user, lambda { |u|
    (u.admin? && DawarichSettings.self_hosted?) ||
      (u.admin? && ENV['SIDEKIQ_USERNAME'].present? && ENV['SIDEKIQ_PASSWORD'].present?)
  } do
    mount Dawarich::SidekiqWeb => '/sidekiq'
  end

  authenticate :user, ->(u) { u.admin? } do
    mount Flipper::UI.app(Flipper) => '/admin/flipper'

    namespace :admin do
      resource :settings, only: %i[show update] do
        post :test_geocoding
      end
    end
  end

  # We want to return a nice error message if the user is not authorized to access Sidekiq.
  # A temporary (302) redirect is intentional: the auth/role/env state that gates
  # /sidekiq can change between requests, so the outcome must be re-evaluated on
  # every visit. A 301 would be permanently cached by browsers with no reference
  # to the current user, locking out visitors who later become authorized.
  match '/sidekiq' => redirect(status: 302) { |_, request|
                        request.flash[:error] = 'You are not authorized to perform this action.'
                        '/'
                      }, via: :get

  namespace :settings do
    resources :general, only: [:index]
    patch 'general', to: 'general#update'
    post 'general/verify_supporter', to: 'general#verify_supporter', as: :verify_supporter
    post 'general/test_email', to: 'general#test_email', as: :test_email

    resources :integrations, only: [:index]
    patch 'integrations', to: 'integrations#update'
    resources :trek_sources, only: %i[create destroy] do
      member do
        get :select_trips
        post :import_trips
        post :sync
      end
    end

    resource :geofencing, only: :show, controller: 'geofencing'
    resources :webhooks, only: %i[show create update destroy] do
      member do
        post :test
        post :regenerate_secret
        post :retry_delivery
      end
    end
    resources :background_jobs, only: %i[index create]
    patch 'background_jobs', to: 'background_jobs#update'
    resource :data_processing, only: %i[show update], controller: 'data_processing' do
      post :recalculate
      post :reapply_anomaly_filter
      post :detect_trips
    end
    resource :visits, only: :show
    resources :users, only: %i[index show create destroy edit update] do
      member do
        post 'regenerate_api_key'
        post 'send_password_reset'
      end
      collection do
        get 'export'
        post 'import'
        post 'invite'
        patch 'update_registration_settings'
      end
    end

    resource :two_factor, only: %i[show create destroy], controller: 'two_factor' do
      post :verify, on: :member
    end

    resource :api_key, only: %i[show create] do
      post :reauthenticate, on: :member
    end

    resource :onboarding, only: [:update] do
      post :demo_data, on: :member
      delete :demo_data, on: :member, action: :destroy_demo_data
    end
  end

  namespace :tracks do
    resource :recalculation, only: :create
  end

  namespace :visits do
    resource :redetections, only: :create
  end

  get 'settings/theme', to: 'settings#theme'
  post 'settings/generate_api_key', to: 'settings#generate_api_key', as: :generate_api_key
  patch 'settings/changelog_consent', to: 'settings#changelog_consent', as: :changelog_consent
  patch 'settings/product_analytics_consent', to: 'settings#product_analytics_consent',
                                              as: :product_analytics_consent

  get  'auth/account_link', to: 'auth/account_links#show', as: :auth_account_link
  get  'auth/account_link/challenge', to: 'auth/account_links#challenge', as: :auth_account_link_challenge
  post 'auth/account_link/challenge', to: 'auth/account_links#confirm', as: :confirm_auth_account_link
  post 'auth/account_link/email',     to: 'auth/account_links#email_fallback', as: :email_fallback_auth_account_link

  get 'users/me/destroy/confirm', to: 'users/destroy_confirmations#show', as: :user_destroy_confirmation

  get 'trial/upgrade', to: 'trial/upgrades#show', as: :trial_upgrade
  get 'trial/resume', to: 'trial/resume#show', as: :trial_resume
  get 'trial/welcome', to: 'trial/welcome#show', as: :trial_welcome

  post 'analytics/first_map_view', to: 'analytics/first_map_views#create', as: :analytics_first_map_view

  resources :imports do
    get :download, on: :member
    resource :extraction, only: %i[create destroy], controller: 'imports/extractions'
  end
  resources :tracks, only: [] do
    resources :segments, controller: 'tracks/segments', only: %i[index update]

    resource :share_link, only: %i[new create destroy], controller: 'tracks/share_links' do
      patch :revoke
      post  :regenerate
      post  :regenerate_phrase
    end
  end
  # Temporary (302) during the unified-timeline rollout; promote to :moved_permanently (301)
  # once the redesign is known-stable so browsers cache the redirect.
  get '/visits', to: redirect(status: 302) { |_params, req|
    status = req.params[:status]
    base = '/map?panel=timeline&date=today'
    status ? "#{base}&status=#{status}" : "#{base}&status=confirmed"
  }
  resources :visits, only: %i[update destroy] do
    collection do
      patch :bulk_update
      delete :bulk_destroy
      post :merge
    end
  end
  resources :areas, only: %i[create update]
  resources :place_duplicate_dismissals, only: %i[create destroy], controller: 'places/duplicate_dismissals'
  resources :places, only: %i[index show new edit destroy create update] do
    member do
      patch :confirm
      post :merge
    end
    collection do
      patch :bulk_update
      delete :bulk_destroy
      post :bulk_merge
      get 'nearby'
    end
    resources :homes, controller: 'places/homes', only: %i[create update destroy]
  end
  resources :homes, only: :create
  resources :exports, only: %i[index create destroy]
  resources :posters, only: %i[create destroy]
  resources :route_videos, only: %i[create destroy]
  resources :notes, only: %i[index new create edit update destroy]
  resources :trips do
    collection do
      get :merge, to: 'trips/merges#new'
      post :merge, to: 'trips/merges#create'
    end
    member do
      post :recalculate
      post :export
      # vicquick fork: create/find this trip's shareable story
      post :story, to: 'stories#create'
    end
    resources :notes, controller: 'trips/notes', only: %i[create update destroy]

    resource :share_link, only: %i[new create destroy], controller: 'trips/share_links' do
      patch :revoke
      post  :regenerate
      post  :regenerate_phrase
    end
  end

  namespace :share_links do
    resource :hub, only: :show, controller: 'hubs'
    resources :shares, only: %i[edit update] do
      member { patch :revoke }
    end
    resource :timeline, only: %i[new create destroy], controller: 'timelines' do
      patch :revoke
      post  :regenerate
      post  :regenerate_phrase
    end
    resource :live, only: %i[new create destroy], controller: 'lives' do
      patch :revoke
      post  :regenerate
      post  :regenerate_phrase
    end
  end
  resources :stories, only: %i[index update destroy]

  # Public shared-link viewer.
  #
  # vicquick fork: this shares the /s/ prefix with our story pages below, so it
  # must be declared FIRST and constrained. shared_links.id is a uuid, while a
  # story token is SecureRandom.urlsafe_base64(16) and never carries the uuid's
  # dash groups — so the constraint separates them with no ambiguity. Declared
  # the other way round (as it was after the sync), the unconstrained :token
  # route swallowed every /s/:id request and shared links 404'd.
  uuid_re = /\h{8}-\h{4}-\h{4}-\h{4}-\h{12}/
  get  '/s/:id',         to: 'shared/links#show',     as: :public_shared_link,        id: uuid_re
  post '/s/:id/unlock',  to: 'shared/links#unlock',   as: :unlock_public_shared_link, id: uuid_re

  # vicquick fork: public cinematic story page — tokened, publish-gated
  get 's/:token', to: 'public/stories#show', as: :story_public
  post 's/:token/unlock', to: 'public/stories#unlock', as: :story_unlock
  get 's/:token/photo/:sig', to: 'public/stories#photo', as: :story_photo, sig: %r{[^/]+}
  resources :tags, except: [:show]

  # Family management routes. Always defined — per-user access is enforced by
  # ApplicationController#ensure_family_feature_available!, since the routes are
  # built at boot and cannot depend on the current user's plan.
  resource :family, only: %i[show new create edit update destroy] do
    resources :invitations, except: %i[new edit update], controller: 'family/invitations'
    resources :members, only: %i[destroy], controller: 'family/memberships'
    resources :location_requests, only: %i[show create], controller: 'family/location_requests' do
      member do
        patch :accept
        patch :decline
      end
    end

    patch 'location_sharing', to: 'family/location_sharing#update', as: :location_sharing
  end

  get 'invitations/:token', to: 'family/invitations#show', as: :public_invitation
  post 'family/memberships', to: 'family/memberships#create', as: :accept_family_invitation

  resources :points, only: %i[index] do
    collection do
      delete :bulk_destroy
    end
    member do
      get :address
    end
  end
  resources :notifications, only: %i[index show destroy] do
    get :open, on: :member
  end
  post 'notifications/mark_as_read', to: 'notifications#mark_as_read', as: :mark_notifications_as_read
  post 'notifications/destroy_all', to: 'notifications#destroy_all', as: :delete_all_notifications
  resources :stats, only: :index do
    collection do
      put :update_all
    end
  end
  post 'achievements/unlocks/next', to: 'achievements/unlocks#next', as: :next_achievement_unlock
  post 'achievements/unlocks/:id/seen', to: 'achievements/unlocks#seen', as: :seen_achievement_unlock
  post 'achievements/unlocks/dismiss', to: 'achievements/unlocks#dismiss', as: :dismiss_achievement_unlocks
  resources :achievement_selections, path: 'achievements/places', controller: 'achievements/selections',
                                    only: %i[create update destroy]
  resources :achievement_cities, path: 'achievements/cities', controller: 'achievements/cities',
                                only: %i[create update destroy]
  resources :achievement_cards, path: 'achievements/cards', controller: 'achievements/collectibles',
                               only: %i[index show] do
    member { patch :toggle_sharing }
  end
  get 'shared/achievement_cards/:uuid/og.png', to: 'shared/collectibles#image', as: :shared_collectible_image
  get 'shared/achievement_cards/:uuid', to: 'shared/collectibles#show', as: :shared_collectible
  resources :achievements, only: %i[index show], param: :key do
    member do
      patch :toggle_sharing
    end
  end
  resources :insights, only: :index do
    collection do
      get :details
      get 'routes/:year', action: :routes, as: :routes, constraints: { year: /\d{4}/ }
    end
  end
  get 'stats/:year', to: 'stats#show', constraints: { year: /\d{4}/ }
  get 'stats/:year/:month', to: 'stats#month', as: :month_stats,
                            constraints: { year: /\d{4}/, month: /(0?[1-9]|1[0-2])/ }
  put 'stats/:year/:month/update',
      to: 'stats#update',
      as: :update_year_month_stats,
      constraints: { year: /\d{4}/, month: /\d{1,2}|all/ }
  get 'shared/month/:uuid', to: 'shared/stats#show', as: :shared_stat
  get 'shared/achievements/:uuid/og.png', to: 'shared/achievements#image', as: :shared_achievement_image
  get 'shared/achievements/:uuid', to: 'shared/achievements#show', as: :shared_achievement

  # Sharing management endpoint (requires auth)
  patch 'stats/:year/:month/sharing',
        to: 'shared/stats#update',
        as: :sharing_stats,
        constraints: { year: /\d{4}/, month: /\d{1,2}/ }

  # User digests routes (yearly/monthly digest reports)
  scope module: 'users' do
    resources :digests, only: %i[index create show destroy], param: :year, as: :users_digests,
                        constraints: { year: /\d{4}/ }
  end
  get 'users/digests/:year/wrapped', to: 'users/wrapped#show', as: :users_digest_wrapped,
                                     constraints: { year: /\d{4}/ }
  patch 'users/digests/:year/wrapped/dismiss', to: 'users/wrapped#dismiss', as: :dismiss_users_digest_wrapped,
        constraints: { year: /\d{4}/ }
  get 'users/digests/:year/wrapped/:scene.png',
      to: 'users/wrapped#image', as: :users_digest_wrapped_image, format: false,
      constraints: { year: /\d{4}/, scene: /distance|countries|cities|busiest_month|transport|year_over_year|summary/ }
  get 'shared/digest/:uuid/og.png', to: 'shared/digests#image', as: :shared_users_digest_og,
                                   format: false, defaults: { card: 'og' }
  get 'shared/digest/:uuid/story.png', to: 'shared/digests#image', as: :shared_users_digest_story,
                                      format: false, defaults: { card: 'story' }
  get 'shared/digest/:uuid', to: 'shared/digests#show', as: :shared_users_digest
  patch 'digests/:year/sharing',
        to: 'shared/digests#update',
        as: :sharing_users_digest,
        constraints: { year: /\d{4}/ }

  root to: 'home#index'

  get 'auth/ios/success', to: 'auth/ios#success', as: :ios_success

  get  'users/auth/apple',          to: 'users/apple_oauth#request_phase', as: :apple_oauth_request
  post 'users/auth/apple/callback', to: 'users/apple_oauth#callback',      as: :apple_oauth_callback

  devise_for :users, controllers: {
    registrations: 'users/registrations',
    sessions: 'users/sessions',
    passwords: 'users/passwords',
    unlocks: 'users/unlocks',
    omniauth_callbacks: 'users/omniauth_callbacks'
  }

  resource :first_admin_setup, only: %i[new create], path: 'setup'

  post 'users/otp_challenge', to: 'users/otp_challenge#create', as: :user_otp_challenge

  # Prometheus metrics endpoint. The web container's response aggregates its own
  # in-process metrics (rails_*, puma_*, activerecord_*) with metrics fetched over
  # the internal docker network from the Sidekiq container's exporter (sidekiq_*,
  # dawarich_archive_*). This keeps Sidekiq's port unexposed externally.
  require 'yabeda/prometheus/exporter'
  require 'dawarich/metrics_basic_auth'
  require 'dawarich/aggregating_metrics'

  aggregating_app = Dawarich::AggregatingMetrics.new(
    Yabeda::Prometheus::Exporter,
    remote_url: ENV.fetch('SIDEKIQ_METRICS_URL', 'http://dawarich_sidekiq:9394/metrics'),
    remote_user: METRICS_USERNAME,
    remote_password: METRICS_PASSWORD
  )
  metrics_app = Dawarich::MetricsBasicAuth.new(aggregating_app)
  mount metrics_app,
        at: '/metrics',
        constraints: ->(_req) { DawarichSettings.prometheus_exporter_enabled? }

  # Map namespace with versioning
  namespace :map do
    # vicquick fork: upstream deleted the Leaflet map (Map::LeafletController is
    # gone as of the 2026-08-20 sync), so /map/v1 can no longer render it —
    # redirect to our canonical /map instead of booting a missing controller.
    get '/v1', to: redirect(path: '/map')
    # vicquick fork: /map is canonical (no version in the URL) — old /map/v2
    # links redirect there, query string preserved.
    get '/v2', as: :v2_legacy, to: redirect { |_p, req|
      req.query_string.to_s.empty? ? '/map' : "/map?#{req.query_string}"
    }
    resources :timeline_feeds, only: [:index] do
      get :track_info, on: :member
      get :calendar, on: :collection
    end
    resource :residency, only: [:show], controller: 'residency'

    # vicquick fork: CORS-adding tile proxy for basemaps whose servers don't
    # send Access-Control-Allow-Origin (memomaps ÖPNV, German state DOP WMS) —
    # MapLibre loads raster tiles with crossOrigin=anonymous, so they'd fail
    # without this. Same-origin → carries the session cookie (login-gated).
    # Explicitly named: without `as:`, Rails fell back to the bare namespace
    # name for these, so `map_path` resolved to the tile proxy (and demanded
    # :provider/:z/:x/:y) instead of the map page.
    get '/tiles/:provider/:z/:x/:y', to: 'tile_proxy#xyz', as: :tile_proxy,
        constraints: { z: /\d+/, x: /\d+/, y: /\d+/, format: /png|jpe?g/ }
    get '/wms/:provider', to: 'tile_proxy#wms', as: :wms_proxy
  end

  # Backward compatibility redirects
  # vicquick fork: /map renders the MapLibre map directly (no redirect) — it's
  # the engine we're standardising on. Named :map, same as upstream, now that
  # the tile-proxy routes above no longer squat on that name.
  get '/map', to: 'map/maplibre#index', as: :map
  # Upstream's name for the same page, so its views and specs work unchanged.
  direct(:map_v2) { |options| route_for(:map, options) }
  # PWA share target — Android "share to Dawarich" lands here (vicquick fork).
  get '/share', to: 'share#receive', as: :share_target
  get '/maps/v2', to: redirect('/map')

  namespace :api do
    namespace :v1 do
      post 'achievements/unlocks/next', to: 'achievements/unlocks#next'
      post 'achievements/unlocks/:id/seen', to: 'achievements/unlocks#seen'
      post 'achievements/unlocks/dismiss', to: 'achievements/unlocks#dismiss'
      resources :achievements, only: %i[index show], param: :key do
        patch :sharing, on: :member
      end

      match 'mcp', to: 'mcp#handle', via: %i[get post delete]
      get   'photos', to: 'photos#index'
      get   'health', to: 'health#index'
      # Directions/routing proxy to self-hosted Valhalla (vicquick fork)
      post  'directions', to: 'routing#directions'
      get   'directions', to: 'routing#directions'
      get   'ride_providers', to: 'routing#providers'
      post  'transit', to: 'routing#transit'
      get   'traffic/incidents', to: 'routing#traffic_incidents'
      # Discovery: nearby POIs (Photon) + place info (OSM tags) — vicquick fork
      get   'nearby',     to: 'discovery#nearby'
      get   'place_info', to: 'discovery#place_info'
      get   'photo_proxy', to: 'discovery#photo_proxy'
      get   'resolve_link', to: 'discovery#resolve_link'
      # Rain radar timeline — proxied so radar CDNs never see the viewer's IP
      # alongside the tile coords they asked for. vicquick fork.
      get   'weather/frames', to: 'weather#frames'
      get   'weather/tile',   to: 'weather#tile'
      get   'ready', to: 'health#ready'
      patch 'settings', to: 'settings#update'
      get   'settings', to: 'settings#index'
      delete 'settings/appearance', to: 'settings#reset_appearance'
      get   'settings/transportation_recalculation_status', to: 'settings#transportation_recalculation_status'
      get   'settings/mobile', to: 'settings/mobile#show'
      patch 'settings/mobile', to: 'settings/mobile#update'
      get   'users/me', to: 'users#me'
      delete 'users/me', to: 'users/destroy#destroy'

      namespace :users do
        scope 'me' do
          resource :two_factor, only: %i[destroy], controller: 'two_factor' do
            post :setup
            post :confirm
            post :backup_codes
          end
        end
      end

      resources :areas,     only: %i[index show create update destroy]
      resources :imports,   only: %i[index show create]
      namespace :imports do
        post :pending, to: 'pending#create'
      end
      resources :webhooks, only: %i[index show create update destroy] do
        member do
          post :test
          post :regenerate_secret
        end
      end
      resources :geofence_events, only: %i[index]
      resources :places, only: %i[index show create update destroy] do
        collection do
          get 'nearby'
          get 'search'
        end
      end
      resources :locations, only: %i[index] do
        collection do
          get 'suggestions'
        end
      end
      resources :points, only: %i[index create update destroy] do
        resource :position, only: :update, controller: 'points/positions'
        patch :mark_valid, on: :member
        collection do
          delete :bulk_destroy
          post :reapply_anomaly_filter
          post :transitions, to: 'points/transitions#create'
        end
      end
      resources :visits, only: %i[index show create update destroy] do
        get 'possible_places', to: 'visits/possible_places#index', on: :member
        post 'select_place', to: 'visits/select_place#create', on: :member
        collection do
          post 'merge', to: 'visits#merge'
          post 'bulk_update', to: 'visits#bulk_update'
          post 'batch', to: 'visits#batch'
        end
      end
      resource :plan, only: [:show], controller: 'plan'
      resource :residency, only: [:show], controller: 'residency'
      resource :demo_data, only: %i[show create destroy], controller: 'demo_data'
      resources :recalculations, only: [:create]
      resources :stats, only: :index
      resources :insights, only: :index do
        collection do
          get :details
        end
      end
      resources :digests, only: %i[index show create destroy], param: :year,
                          constraints: { year: /\d{4}/ }
      resources :tags, only: [] do
        collection do
          get 'privacy_zones'
        end
      end

      namespace :overland do
        resources :batches, only: :create
      end

      namespace :owntracks do
        resources :points, only: :create
      end

      namespace :traccar do
        resources :points, only: :create
      end

      namespace :countries do
        resources :borders, only: :index
        resources :visited, only: :index
        resources :visited_cities, only: :index
      end

      get 'maps/statistics', to: 'maps/statistics#index'

      namespace :points do
        get 'tracked_months', to: 'tracked_months#index'
      end

      namespace :tiles do
        get 'hexagons/:z/:x/:y.mvt', to: 'hexagons#show', defaults: { format: :mvt }
        get 'points/:z/:x/:y.mvt', to: 'points#show', defaults: { format: :mvt }
        get 'tracks/:z/:x/:y.mvt', to: 'tracks#show', defaults: { format: :mvt }
        get 'trips/:trip_id/:z/:x/:y.mvt', to: 'trips#show', defaults: { format: :mvt }
      end

      resources :photos, only: %i[index] do
        member do
          get 'thumbnail', constraints: { id: %r{[^/]+} }
        end
      end

      resources :tracks, only: %i[index show] do
        resources :points, only: [:index], controller: 'tracks/points'
        resources :segments, only: %i[index update], controller: 'tracks/segments'
      end

      resources :timeline, only: [:index]

      resources :flights, only: %i[index]

      namespace :maps do
        resources :hexagons, only: [:index] do
          collection do
            get :bounds
            get :fog
          end
        end
      end

      namespace :immich do
        post 'enrich/scan', to: 'enrich#scan'
        post 'enrich', to: 'enrich#create'
        # Native photos-on-map (vicquick fork): clustered markers + key-safe thumbnails
        get 'markers', to: 'markers#index'
        get 'thumb/:id', to: 'markers#thumb', constraints: { id: %r{[^/]+} }
      end

      namespace :families do
        resource :mine, only: %i[show create update destroy], controller: 'mine'
        resource :sharing, only: [:update], controller: 'sharing'
        resources :invitations, only: %i[create destroy] do
          collection do
            post :preview
            post :accept
          end
        end
        resources :members, only: :destroy, param: :user_id
        resources :locations, only: [:index] do
          collection do
            get :history
          end
        end
        resources :location_requests, only: [:create] do
          member do
            post :accept
            post :decline
          end
        end
      end

      resources :notes, only: %i[index show create update destroy]
      resources :trips, only: %i[index show create update destroy]
      namespace :shared do
        get ':id/trip',   to: 'trips#show'
        get ':id/points', to: 'points#index'
        get ':id/route',  to: 'points#route'
        get ':id/tiles/:z/:x/:y.mvt', to: 'tiles#show', defaults: { format: :mvt }
        get ':id/photos', to: 'photos#index'
        get ':id/photos/:photo_id/thumbnail', to: 'photos#thumbnail', constraints: { photo_id: %r{[^/]+} }
      end

      post 'subscriptions/callback', to: 'subscriptions#callback'
      post 'users/exist', to: 'users#exist'

      namespace :auth do
        post 'register', to: 'registrations#create'
        post 'login',    to: 'sessions#create'
        post 'apple',    to: 'apple#create'
        post 'google',   to: 'google#create'
        post 'otp_challenge', to: 'otp_challenges#create'
      end
    end
  end
end
