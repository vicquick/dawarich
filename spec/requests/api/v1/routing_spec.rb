# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Api::V1::Routing', type: :request do
  let(:user) { create(:user) }
  let(:headers) { { 'Authorization' => "Bearer #{user.api_key}" } }

  before do
    stub_const('ENV', ENV.to_h.merge('MOTIS_URL' => 'http://192.0.2.1:8080', 'VALHALLA_URL' => 'http://192.0.2.2:8002'))
  end

  describe 'POST /api/v1/directions' do
    let(:locations) { [{ lat: 52.52, lon: 13.41 }, { lat: 52.51, lon: 13.37 }] }

    before do
      stub_request(:post, 'http://192.0.2.2:8002/route')
        .to_return(status: 200, body: { trip: { legs: [{ shape: '', maneuvers: [] }], summary: {} } }.to_json)
    end

    it 'asks for instructions in the requested language' do
      post '/api/v1/directions', params: { locations: locations, language: 'de-DE' }, headers: headers, as: :json

      expect(response).to have_http_status(:ok)
      expect(WebMock).to have_requested(:post, 'http://192.0.2.2:8002/route')
        .with(body: hash_including('directions_options' => { 'units' => 'kilometers', 'language' => 'de-DE' }))
    end

    it 'falls back to English for an unknown language' do
      post '/api/v1/directions', params: { locations: locations, language: 'xx' }, headers: headers, as: :json

      expect(WebMock).to have_requested(:post, 'http://192.0.2.2:8002/route')
        .with(body: hash_including('directions_options' => { 'units' => 'kilometers', 'language' => 'en-US' }))
    end
  end

  describe 'POST /api/v1/transit' do
    let(:trip) { { from: { lat: 52.52, lon: 13.41 }, to: { lat: 52.39, lon: 13.06 } } }
    let(:itineraries) do
      [{ startTime: '2026-12-24T06:32:00Z', legs: [] }, { startTime: '2026-12-24T06:56:00Z', legs: [] }]
    end

    before do
      stub_request(:get, %r{\Ahttp://192\.0\.2\.1:8080/api/v1/plan})
        .to_return(status: 200, body: { itineraries: itineraries }.to_json)
    end

    it 'offers the latest departure first when arriving by a time' do
      post '/api/v1/transit', params: trip.merge(time: '2026-12-24T08:00:00.000Z', arrive_by: true),
                              headers: headers, as: :json

      expect(WebMock).to have_requested(:get, 'http://192.0.2.1:8080/api/v1/plan')
        .with(query: hash_including('time' => '2026-12-24T08:00:00Z', 'arriveBy' => 'true'))
      starts = response.parsed_body['itineraries'].pluck('start_time')
      expect(starts).to eq(starts.sort.reverse)
    end

    it 'leaves now without a time' do
      post '/api/v1/transit', params: trip, headers: headers, as: :json

      expect(response).to have_http_status(:ok)
      expect(WebMock).to have_requested(:get, 'http://192.0.2.1:8080/api/v1/plan')
        .with(query: hash_including('arriveBy' => 'false'))
    end

    it 'rejects a time it cannot read' do
      post '/api/v1/transit', params: trip.merge(time: 'soon'), headers: headers, as: :json

      expect(response).to have_http_status(:unprocessable_content)
    end
  end
end
